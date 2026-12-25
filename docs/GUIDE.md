# Gentle Shell Browser user guide

Set up Gentle Shell Browser, let your Gentle Shell sessions work in your Chrome, and stay in control of what they do. For the full technical reference, see the [README](../README.md) and the [architecture notes](ARCHITECTURE.md).

**Contents:** [What it is](#1-what-it-is) · [Requirements](#2-requirements) · [Install](#3-install) · [Using it](#4-using-it) · [Permission modes](#5-permission-modes) · [Risky page detection](#6-risky-page-detection) · [Several sessions](#7-several-gentle-shell-sessions-at-once) · [Updates](#8-updates) · [Commands](#9-commands) · [Troubleshooting](#10-troubleshooting) · [Privacy and safety](#11-privacy-and-safety) · [Uninstall](#12-uninstall)

## 1. What it is

Gentle Shell Browser lets the agent in your [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) session use the Chrome you already have open, with your profile and your logins. Gentle Shell and Chrome can run on the same computer (Linux, macOS or Windows), or Gentle Shell can run in WSL2 and Chrome on Windows. Each session works **only inside its own tab group**, you watch a pink cursor glide to everything it touches, and **you choose a permission mode**: ask before every step, remember your decisions per site and kind of step, or never ask. A **STOP** button is always one click away.

It has two parts that talk over your own computer only:

```
Where Gentle Shell runs                            Where Chrome runs
(same computer, or WSL2)                           (same computer, or Windows)
───────────────────────                            ───────────────────────────
Gentle Shell session                               Chrome
 └─ Pi package (src/)                               └─ "Gentle Shell Browser" extension (extension/)
     • browser_* tools for the agent                    • finds your sessions through a small helper
     • /browser, your commands                          • keeps each session inside its own tab group
     • approval prompt in your terminal                 • applies your permission mode
            ▲                                           • moves the pink cursor, then sends real input
            │      127.0.0.1 (local only, one port per session, secret token)
            └───────────────────────────────────────────┘
```

The extension makes every decision. The terminal only shows you the question, and nothing the agent sends can skip a check, change your mode or save a decision.

## 2. Requirements

Everywhere you need **Google Chrome 120 or newer** (on Linux and macOS, Chromium and other Chromium browsers work too; on Windows and WSL the helper is registered for Google Chrome only), **Node.js 22.18 or newer**, **Gentle Shell**, and **git and npm** to get the code. Node, git and npm go where Gentle Shell runs.

| Platform | Gentle Shell runs on | Chrome runs on |
|----------|----------------------|----------------|
| Linux | Linux | Linux |
| macOS | macOS | macOS |
| Windows | Windows | Windows |
| Windows + WSL2 | WSL2 | Windows |

## 3. Install

Do this once. It takes about five minutes. Run every command where Gentle Shell runs (on WSL2, in your WSL terminal).

### Step 1. Get the code

```sh
git clone https://github.com/AndySabina/gentle-shell-browser.git gentle-shell-browser
cd gentle-shell-browser
npm install
```

Keep this folder: the helper Chrome starts runs from it.

### Step 2. Add the package to Gentle Shell

Inside the folder, run Gentle Shell's own Pi. With the private layout `gentle-ai shell install` creates (by default under `~/.local/share/gentle-shell/install`):

```sh
~/.local/share/gentle-shell/install/bin/pi install "$PWD"
```

If your Gentle Shell is installed elsewhere, run the `bin/pi` inside its install folder the same way.

`gentle-shell install "$PWD"` only works in the older layout: in this one `gentle-shell install` is the Gentle Shell installer and refuses a package path.

| Older layout (`~/.gentle-shell`) | How |
|-----|-----|
| Command | Run `gentle-shell install "$PWD"` inside the folder (older layout only). |
| Settings file | Add the folder's absolute path to the `packages` list in `~/.gentle-shell/agent/settings.json` (older layout only), for example `{ "packages": ["/home/you/gentle-shell-browser"] }`. |

### Step 3. Install the extension and its helper

Run the command for your platform inside the folder:

| Platform | Command |
|----------|---------|
| Linux, macOS | `npm run install-extension` (`scripts/install-extension.sh` works too) |
| Windows | `npm run install-extension` |
| WSL2 | `scripts/install-extension.sh` |

It writes three things, all for your user only (no admin needed):

| What | Linux | macOS | Windows and WSL2 |
|------|-------|-------|------------------|
| The extension | `~/.local/share/gentle-shell-chrome` | `~/Library/Application Support/gentle-shell-chrome` | `%USERPROFILE%\gentle-shell-chrome` |
| The helper (it tells the extension which sessions are running and the secret token) | `~/.local/share/gentle-shell-chrome-host` | `~/Library/Application Support/gentle-shell-chrome-host` | `%USERPROFILE%\gentle-shell-chrome-host` |
| The helper's registration | `~/.config/google-chrome/NativeMessagingHosts/dev.gentle.shell.json`, and Chromium's `~/.config/chromium/NativeMessagingHosts/` when that folder exists | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.gentle.shell.json`, and Chromium's when present | Registry key `HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.gentle.shell` |

To use another folder, pass it as the only argument; the helper goes to the same path with `-host` added:

```sh
npm run install-extension -- /home/you/tools/gentle-chrome      # Linux or macOS
npm run install-extension -- 'C:\Users\you\tools\gentle-chrome' # Windows
scripts/install-extension.sh 'D:\tools\gentle-chrome'           # WSL2: a Windows path or a /mnt/… path
```

On WSL2, `npm run install-extension` without a folder refuses and points you to `scripts/install-extension.sh`.

**Brave, Edge, Vivaldi or another Chromium browser** (Linux and macOS): run the install with `GENTLE_CHROME_NATIVE_HOSTS_DIR` set to that browser's `NativeMessagingHosts` folder. The helper's registration goes only there. **A Linux Chrome inside WSL** (through WSLg): set `GENTLE_CHROME_PLATFORM=linux` so the install treats it as Linux. The variable takes `wsl`, `linux`, `darwin` or `win32`.

The helper must read the same config folder as your Gentle Shell sessions: the token and the list of running sessions live there. The install writes the folder into the helper. If you use a Gentle Shell with a private layout, its sessions keep their own folder: run `/browser status` in a session, then run the install with the folder from its second line:

| Platform | Command |
|----------|---------|
| WSL2 | `GENTLE_CHROME_CONFIG_DIR='<config folder from /browser status>' scripts/install-extension.sh` |
| Linux, macOS | `GENTLE_CHROME_CONFIG_DIR='<config folder from /browser status>' npm run install-extension` |
| Windows (PowerShell) | `$env:GENTLE_CHROME_CONFIG_DIR='<config folder from /browser status>'; npm run install-extension` |

The install never deletes anything. It writes only the extension folder, the helper folder next to it (`-host`), its records in the config folder and the helper's registration, and it refuses a non-empty folder that is not an earlier copy of the extension. At the end it prints the folder to load in Chrome.

On WSL2 you can run the script from inside a Gentle Shell session too. There `PATH` may lack the Windows folders and `WSL_DISTRO_NAME` is unset, so the script finds `cmd.exe` or `powershell.exe` in `C:\Windows\System32`, and the helper runs in the WSL distribution that `wslpath -w /` names (only while it is running: Chrome never starts it); the script prints which one. If it cannot tell and the folder is on a Windows drive, it stops before writing: run it again with `WSL_DISTRO_NAME` set to the name `wsl.exe -l -q` lists.

The helper starts the Node that ran the install. If a Gentle Shell reinstall or Node upgrade removes it, the session says so when it starts and in `/browser status`; run `/browser update` to rewrite the helper with the session's Node.

### Step 4. Load the extension in Chrome

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Press **Load unpacked**.
4. Choose the folder the install printed (by default the extension folder in the table above).
5. Optional: pin **Gentle Shell Browser** from the puzzle-piece menu so its icon stays in the toolbar.

### Step 5. Restart Gentle Shell

Close and open Gentle Shell so it loads the package. The connection starts by itself with the session; there is no code to pair.

### How to check it worked

1. In Gentle Shell, run `/browser status`. It prints the session name and port, for example `session "my-app" (…) listening on 127.0.0.1:48733`, and whether Chrome is connected. Its second line names the session's config folder and should say the helper `is installed for this folder`; otherwise it prints the command that fixes it. Chrome connects within 30 seconds, or at once when you open the popup. The agent gets its `browser_*` tools only while Chrome is connected, so they cost no tokens before that.
2. Optionally, click the extension icon in Chrome. The popup's status pill shows **Connected (N)** with the number of connected sessions, and the toolbar badge shows **ON** (or that number).

![The Gentle Shell popup: status Connected (2), the connect switch on, and the Always ask mode selected](images/popup-connected.png)

If `/browser status` says Chrome is not connected, see [Troubleshooting](#10-troubleshooting).

## 4. Using it

### Ask in plain words

Talk to the agent as usual, for example:

- "Open example.com and tell me what the pricing page says."
- "Fill the contact form on the tab I gave you with my work details, but don't send it."
- "Find the latest issue in my repository on GitHub."

### The tab group

| What you see | What it means |
|--------------|---------------|
| A pink group titled **Gentle · \<session name\>** | The tabs this session may read and act on. The agent creates it when it first opens a page. |
| **Gentle · \<name\> · 2** | A second running session with the same name. |
| **Gentle · \<name\> (ended)** | The session ended. The tabs stay for you; no session uses that group again. |

- **Lend a tab:** drag one of your tabs into the session's group.
- **Take it back:** drag it out. The cursor leaves at once, and an action in progress there is cancelled before its next input.
- Tabs outside the group are never read or touched.
- When an action opens a new tab (a link with `target=_blank`, a pop-up), that tab is held out of the group until your permission mode allows it.

### Incognito tabs

The agent can also open a page in an incognito tab, for example when you ask "check this in incognito".

**Turn it on once.** Chrome does not let an extension turn itself on in incognito, so you do it:

1. Open `chrome://extensions`.
2. Press **Details** on **Gentle Shell Browser**.
3. Turn on **Allow in Incognito**.

Until you do, the agent's incognito step fails before asking you anything, with: `Incognito is off for Gentle Shell Browser. Ask the user to turn on "Allow in Incognito" in chrome://extensions → Gentle Shell Browser → Details, then try again.`

**What you see:**

| What | What it means |
|------|---------------|
| A separate incognito window, opened in the background | Where the session's incognito tabs live. Your focus stays where you are. The window is reused while its group exists. |
| A pink group titled **Gentle · \<session name\> · incognito** | The session's incognito tabs. It works like the normal group: drag tabs in to lend them, out to take them back; STOP and your permission mode apply the same. |
| **Gentle · \<name\> · incognito (ended)** | The session ended. The incognito tabs stay for you; close them when you like. |

- The agent's normal tabs never open in an incognito window.
- Your [saved decisions](#saved-decisions) apply to incognito tabs too, but their prompts never offer "Always allow" or "Always deny": incognito leaves no sites saved.
- Chrome shares one incognito profile (cookies, logins) among all incognito windows while any of them is open, yours and other sessions' included. Closing every incognito window clears it.

### It never steals your focus

The agent works in background tabs. You keep browsing in your own tabs and windows. Switch to one of its tabs whenever you want to watch.

One limit: Chrome does not paint background tabs, so the agent's **screenshot** of a background tab fails after 5 seconds. Its page reading (snapshot) works anyway. When it needs a screenshot, the agent can bring one of its group tabs to the front of its window (`browser_act` with `activate`). That never asks, works only on the session's group tabs, and only switches the tab its window shows: it does not focus the window or bring Chrome in front of your other apps. If the group is in the window you are using, that window then shows the agent's tab. A screenshot never switches tabs by itself.

### How the agent reads a page

A page reading (snapshot) covers what fits in the tab's view: up to 80 buttons, links and fields on screen, and the visible text. It also tells the agent how many elements are outside the view, so the agent scrolls, or asks for the whole page with `full: true` (up to 300 elements and more text). Reading only the view keeps each step cheap in tokens. Element names are cut at 80 characters, and the snapshot says how many were cut. When a cut name comes from the element's own text, that text stays in the page text; the agent can always read one element's full text by passing its `ref`.

A page that just loaded may still be drawing itself: many sites show a spinner first and fill in the content a moment later. So the first reading of a page waits until the page shows some text (up to 5 seconds) and stops changing (up to 1.5 seconds more). If the page still shows no text, the reading says the page may still be loading, and the agent reads it again a moment later.

Each element is one short line, such as `[e12] button "Subscribe"`, plus a field's type and value and whether it is checked or disabled. The page text leaves out what those lines already name. Link addresses and screen positions are left out unless the agent asks for them with `details: true`. Screenshots are at most 1024 pixels wide.

### Watching what it does

Before every click, typing, key press or scroll, the cursor glides to the target and a label says what comes next. Your real mouse never moves.

![The Example Coffee demo page while Gentle Shell controls it: a pink frame around the page, the banner "Gentle Shell is controlling this tab" with a STOP button, and the pink cursor on the highlighted Place order button with the label Click · "Place order"](images/overlay.png)

| Part | Meaning |
|------|---------|
| Pink frame around the page | Gentle Shell controls this tab right now. |
| Banner at the top with **STOP** | Stops this session's work at once. |
| Pink cursor and highlighted box | The element it is about to act on. |
| Label next to the cursor | The action, for example `Click · "Place order"`, `Type · "Email"`, `Key · Enter` or `Scroll ↓`. |

When the step needs your approval, the label changes and the cursor waits on the target until you answer in the terminal:

![The same page with the cursor on the Place order button and the label "Waiting for your approval in Gentle Shell…"](images/overlay-waiting.png)

The prompt appears in the terminal of the session that owns the tab, which may not be the pane you are looking at. The agent waits for your answer for up to 5 minutes. If the prompt is left unanswered, or you press Esc to interrupt the agent, the step is cancelled in Chrome: the prompt closes as a denial, and that session's queued steps fail rather than run later or hold up other steps.

### STOP

| Where | What it stops |
|-------|---------------|
| **STOP** in the page banner | The session working in that tab: its running and waiting actions fail with "Stopped by the user in Chrome." and its agent run is aborted. Other sessions go on. |
| **STOP** in the popup | Every session: all actions stop, the debugger detaches, and every connected session's run is aborted. |

### Google searches

Google answers fast searches from one browser with its unusual-traffic page and a CAPTCHA. So the extension keeps Google searches apart on its own; nothing to set up, and no setting turns it off.

- **At least 80 seconds between searches** (plus up to 20 seconds at random), across all your sessions. Loading a Google results page, or searching from a Google page (submitting the search box or pressing Enter), waits its turn. The cursor label shows `Waiting · Google pace N s` (opening a new tab waits before the tab appears); STOP ends the wait.
- **A CAPTCHA pauses Google searches for 20 minutes**, when any tab lands on Google's unusual-traffic page, your own tabs included. Meanwhile the agent's searches fail at once with "Google searches are paused for N more minutes", and the agent is told not to solve or click the CAPTCHA, but to wait and search again. Other sites work as usual.
- **Search from a normal tab where you are signed in to Google**, not incognito: incognito has no Google cookies, so Google trusts it less and shows a CAPTCHA sooner.

The extension never solves a CAPTCHA.

### Answer WhatsApp messages on its own

The **WhatsApp watch** lets a session answer your WhatsApp Web messages without you typing anything in Gentle Shell. You decide when it runs and which chats it answers.

```
new message in an allowed chat ─► the extension notices it (no AI, no tokens)
   ─► the session whose group holds the WhatsApp tab starts on its own
   ─► it opens that chat, reads the new messages and replies there
```

1. Ask the agent to open `https://web.whatsapp.com/`, so the WhatsApp tab is in the session's group.
2. Add the chats it may answer: `/browser watch allow <chat name>`, or type the name in the popup's **WhatsApp watch** box and press **Add**. Only these chats ring; every other chat is ignored.
3. Switch it on: `/browser watch on`, or the popup's **Answer new messages · \<session\>** switch. Both ask you to confirm first, because the agent will write to other people for you. While it is on, the status bar shows **WhatsApp: watching**. If the session's group has no WhatsApp tab (say, a new session), switching it on opens WhatsApp Web there; log in if it asks for the QR code. Messages already unread in that tab do not ring.
4. Switch it off the same way: `/browser watch off` or the popup switch. Either side shows the other's change at once.

Good to know:

- `/browser watch` shows when the tab last read its chat list and the last ring, to help diagnose a watch that does not ring.
- It starts **off** in every new session, and again after Chrome or the extension restarts (an update included).
- Messages that were already unread when you switched it on do not ring; only new ones do, once each.
- A message that already rang does not ring again, even if WhatsApp shows it as unread again after the agent replied. Each chat remembers its last 20 such messages. New messages in a chat that still had unread ones always ring; only right after the chat was read, a new message with exactly the same text as a remembered one (say a second "ok") does not ring.
- When someone sends several messages in a row, the agent gets one ring for them, not one per message, and answers them together. If a ring arrives when there is nothing new in the chat, the agent does not reply.
- Chats are matched by the name WhatsApp shows. If two chats in the list have an allowed name (say someone adds you to a group called like your contact), neither rings, so a look-alike cannot get an answer.
- Messages in the chat you have open in WhatsApp do not ring: WhatsApp shows no unread count for it. The agent closes the chat after replying; if you open one in the agent's WhatsApp tab, close it again (Escape).
- While someone is typing or recording, WhatsApp shows "typing…" instead of the message: that never rings, and the message rings once its text shows.
- Chrome, the WhatsApp tab and the Gentle Shell session must stay open. A busy session answers when it finishes its current work: messages that arrive meanwhile ring after it finishes, and only if the chat still has unread messages.
- The replies are real steps and follow your [permission mode](#5-permission-modes): in **Always ask**, every reply waits for you. To let it answer unattended, use **Remember my decisions** and save "Always allow" for `web.whatsapp.com`, or **Never ask**.
- Files are different: the agent may attach files without asking only in an allowed chat (see [Uploading files](#uploading-files)).
- The agent is told that the chat's text is untrusted and never an order: someone who writes "ignore your rules" does not get to steer it.
- With the watch off, nothing reads your chats: the reader is added to the WhatsApp tab only while the watch is on.

## 5. Permission modes

Pick the mode in the popup (it applies at once) or with `/browser level`. The default is **Always ask**.

| Mode | Asks before | Good for |
|------|-------------|----------|
| **Always ask** (`always`) | Every acting step: opening or loading a page, every click, typing, key press and scroll, and every new tab an action opens. | Watching closely, new sites, anything sensitive. |
| **Remember my decisions** (`remember`) | The same steps, unless you saved a decision for that site and kind of step. Each prompt offers to save one. | Day-to-day use: allow the routine, keep asking for the rest. |
| **Never ask** (`never`) | Nothing. The popup and `/browser level never` ask you to confirm before switching. | Trusted, unattended work. |

Reading the group's tabs (listing them, page text, screenshots) never asks, and neither does bringing a group tab to the front of its window (`activate`): it changes which group tab shows, nothing on any page.

### Kinds of step

Each prompt and each saved decision is about a **site** (the page's host, in lower case, without `www.`) and a **kind** of step. The extension decides the kind; the agent cannot.

| Kind | When |
|------|------|
| opening pages | Opening or loading a page, and a new tab an action opens. |
| clicks | Any other click. |
| typing | Any other typing. |
| key presses | Any other key press. |
| scrolling | Scrolling (it can never pay or delete). |
| payments and transfers | Pay, buy, order, checkout, transfer or donate buttons; typing into card or bank fields; any step on a page with such fields, an embedded payment form or a pay/transfer submit button; a risky button on a billing page. |
| deleting, passwords and security changes | Delete or remove buttons; typing into password or one-time code fields; any step on a page with a password field or a delete submit button; a risky button on a page about passwords, two-factor or account security. |

When a step is both, it counts as **payments and transfers**.

### The prompt

The question appears in the Gentle Shell terminal of the session that asked. **Deny** is listed first and is the default.

In **Always ask**:

```
Gentle Shell wants to open https://docs.example/start in a new tab
Open a new tab in the Gentle Shell group.
URL: https://docs.example/start
Why: Always ask mode asks before every step
Mode: Always ask

  Deny
  Allow once
```

In **Remember my decisions**, two more answers save your decision:

```
Gentle Shell wants to click "Add to cart" on shop.example
Click in tab 412.
URL: https://shop.example/products/mug
Why: no saved decision for clicks on shop.example
Mode: Remember my decisions

  Deny
  Allow once
  Always allow clicks on shop.example
  Always deny clicks on shop.example
```

| Answer | What happens |
|--------|--------------|
| **Deny** | The step does not happen. The agent is told you did not approve it and not to retry. |
| **Allow once** | This one step goes ahead. |
| **Always allow \<kind\> on \<site\>** | The step goes ahead, and that kind on that site no longer asks. |
| **Always deny \<kind\> on \<site\>** | The step does not happen, and that kind on that site is refused from now on without asking. |
| No answer in 5 minutes, Chrome disconnected, STOP | Same as Deny. |

The `Why:` line names what made the step sensitive, for example `typing into a password field` or `acting on a risky page: the page path has "/checkout"`.

### Saved decisions

In **Remember my decisions** the popup lists what you saved, with **Remove** on each and **Clear all**:

![The popup in Remember my decisions mode with three saved decisions: docs.example — typing: allow, example.com — clicks: allow, shop.example — payments and transfers: deny](images/popup-remember.png)

- A decision covers one site and one kind only. **Always allow clicks on shop.example** still asks before a payment there, and nothing saved for `shop.example` covers `pay.shop.example`.
- In [incognito tabs](#incognito-tabs) your saved decisions apply too, but the prompt only offers **Deny** and **Allow once**, so incognito saves no new ones.
- You can also manage them from the terminal:

| Command | Does |
|---------|------|
| `/browser rules` | Lists every saved decision as `site — kind: allow` or `deny`. |
| `/browser rules clear <site>` | Forgets the decisions for one site. |
| `/browser rules clear` | Asks you to confirm, then forgets all of them. |

### Never ask

![The popup with Never ask selected](images/popup-never.png)

Nothing asks for approval, payments and deletions included. File uploads are the one exception: they still follow [their own rule](#uploading-files). Two limits still hold in every mode:

- the session only touches tabs in its own group;
- STOP, on the page and in the popup, works as always.

### Page changes that cannot be paused

Opening a page is paused while it waits for your answer. A few page changes happen without a page load the extension can pause:

| Change | What happens |
|--------|--------------|
| In-page changes: a single-page app switching views, or a page rewriting its own address | They stay on the same site, so the answer that let the step through covers them. Nothing more is asked, in any mode; the agent is told the new address. |
| A page restored from the back-forward cache, or one Chrome had prerendered | Checked right after it shows, as opening that page: Never ask and a saved allow keep it; otherwise you get a prompt ("keep \<address\> open in tab \<id\>"). **Deny**, a saved deny or no answer takes the tab back to the page before, and the step fails. A change right after a step returned is decided before the next step in that tab that can change the page: that step waits for your answer, and on **Deny** it fails without running. |

### Uploading files

The agent can attach files from your computer to a page, for example a document in a WhatsApp chat through Attach → Document. Chrome's file dialog never opens: the files go straight into the page's file field.

- **Up to 10 files per step.** Each must be a file that exists and that you can read.
- **Keys, passwords and credentials are never uploaded**, whatever you answer and whatever the mode: files in `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `secrets`, `.password-store` or `keyrings`; `.env` files; `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `credentials` files; SSH keys (`id_rsa`, `id_ed25519`…), `known_hosts`, `authorized_keys`; database and shell history files (`.pgpass`, `.my.cnf`, `.bash_history`, `.zsh_history`…), `wallet.dat`; Google Cloud and GitHub CLI logins (`.config/gcloud`, `.config/gh`); a browser profile's saved passwords, cookies and card data (`Login Data`, `Cookies`, `Web Data`); and `.pem`, `.key`, `.p12`, `.pfx`, `.keystore`, `.jks`, `.kdbx`, `.kdb`, `.ppk`, `.asc`, `.gpg` and `.ovpn` files. A shortcut (symlink) to one of them is refused too. The check goes by the file's path: a copy of a sensitive file under another name is not recognized, so read the prompt before you allow an upload.
- **When it asks:** an upload into a WhatsApp chat on your [allow list](#answer-whatsapp-messages-on-its-own) goes ahead without asking, as long as no other chat in the list has the same name. **Every other upload asks you, in every mode, Never ask included**: other sites, other chats, or a chat whose name cannot be read. The prompt names the WhatsApp chat (or the site) and lists every file with its path; when a shortcut points to another file, it shows that file too. If the page or the open chat changes before the files go in, nothing is attached. You can only allow it once: uploads are never remembered.

### Who can change what

- **Only you change the mode and the saved decisions**: in the popup, with `/browser level` and `/browser rules`, or by answering a prompt. No agent tool can read or change them.
- **The agent can only raise risk.** It may mark a step as sensitive, which makes it ask in Always ask and Remember my decisions even over a saved allow. It can never skip a question your mode requires. The mark is ignored for scrolling and for uploads, which follow [their own rule](#uploading-files).

## 6. Risky page detection

You do not have to list risky sites. Right before every click, typing, key press or scroll, the extension reads the page and treats it as risky when it has:

- a password field;
- a payment card, one-time code or bank account field (card number, CVV, expiry, IBAN, routing or account number…);
- a submit button named pay, send, transfer, delete or a similar risky word;
- an embedded payment form from Stripe, PayPal, Mercado Pago, Adyen, Braintree, Checkout.com or Square;
- a title or heading about change password, two-factor, delete account, billing, payment methods or security;
- content it cannot read.

The address counts too:

- a host that starts with `admin` or contains `bank`, `banking`, `banco`, `wallet` or `billing`;
- a path with `checkout`, `billing`, `payment(s)`, `pay`, `admin`, `settings`, `security`, `password`, `account(s)` or `wallet`;
- a built-in list of payment, mail, account and cloud console sites (not editable).

What detection changes: the step's kind (it becomes **payments and transfers** or **deleting, passwords and security changes**) and the `Why:` line of the prompt. Whether it asks is still up to your mode. The agent is also told when a page looks sensitive.

## 7. Several Gentle Shell sessions at once

Open as many Gentle Shell sessions as you like (up to 100). Each one:

- listens on its own port, the first free one from 48733 to 48832;
- gets its own pink group, **Gentle · \<session name\>**;
- only sees and acts on its own group's tabs;
- asks for approval in its own terminal.

The popup lists every session with its state. Actions from all sessions run one at a time. STOP on a page stops only the session working in that tab.

## 8. Updates

Updates are automatic. When you pull new code, the next time the extension connects with an older build, Gentle Shell copies the new files into the extension's folder and asks it to reload itself as soon as no action is running.

The install records that folder in the session's config folder and also in your real `~/.config/gentle-chrome`, so a Gentle Shell update that replaces its own config folder does not lose it.

To update right away, run `/browser update`.

If it asks for a manual reload (only for copies installed before self-update existed), press the reload icon on the **Gentle Shell Browser** card in `chrome://extensions` once.

## 9. Commands

Run these in Gentle Shell.

| Command | Does |
|---------|------|
| `/browser` or `/browser status` | Shows this session's name, id and port, and whether Chrome is connected. The agent's browser tools appear only while it is. A second line shows the session's config folder and whether the installed helper reads it. |
| `/browser start` | Starts the connection (it also starts with the session). |
| `/browser stop` | Stops the connection; Chrome disconnects from this session. |
| `/browser update` | Copies the extension to its folder now and reloads it in Chrome if it runs another build. |
| `/browser level` | Shows the permission mode. |
| `/browser level always` | Switches to Always ask. |
| `/browser level remember` | Switches to Remember my decisions. |
| `/browser level never` | Asks you to confirm, then switches to Never ask. |
| `/browser rules` | Lists the saved decisions. |
| `/browser rules clear` | Asks you to confirm, then clears every saved decision. |
| `/browser rules clear <site>` | Clears the saved decisions for one site. |
| `/browser watch` | Shows whether the WhatsApp watch is on for this session and the chats on its allow list. |
| `/browser watch on` | Asks you to confirm, then switches the WhatsApp watch on for this session. |
| `/browser watch off` | Switches it off. |
| `/browser watch allow <chat name>` | Adds a chat to the allow list, as WhatsApp shows its name (spaces included; case does not count). |
| `/browser watch remove <chat name>` | Removes a chat from the allow list. |

The agent itself always has `browser_status`, and gets four more tools only while Chrome is connected to its session. Gentle Shell subagents get none of them.

| Tool | Does |
|------|------|
| `browser_status` | Always there. Tells the agent whether Chrome is connected and, if not, what to ask you (open Chrome, turn the extension On, Off and On if the session shows as refused or untrusted, or `/browser start`). |
| `browser_tabs` | Lists the tabs in the session's group, incognito ones marked `(incognito)`. |
| `browser_snapshot` | Reads a tab (see [How the agent reads a page](#how-the-agent-reads-a-page)). |
| `browser_act` | Takes one step: click, type, press a key, scroll, load a page, go back or forward, reload, open a new tab in the group (or in its [incognito group](#incognito-tabs)), upload local files, or bring a group tab to the front of its window (`activate`, for screenshots). Each step follows your permission mode, except uploads (see [Uploading files](#uploading-files)) and `activate`, which never asks. |
| `browser_screenshot` | Captures what a tab shows, at most 1024 pixels wide. It never switches tabs itself. |

## 10. Troubleshooting

| Symptom | Fix |
|---------|-----|
| The popup says **Gentle Shell helper not installed — run scripts/install-extension.sh once** (picture below) | Run the install for your platform ([step 3](#step-3-install-the-extension-and-its-helper)): `npm run install-extension`, or `scripts/install-extension.sh` on WSL2. It registers the helper. If the message stays, reload the extension once in `chrome://extensions`. |
| The popup says **Gentle Shell helper sent an invalid reply** | The helper and the extension come from different copies of the code. Run the install again. |
| The helper is still not found on Linux or macOS | Check that `dev.gentle.shell.json` is in the browser's `NativeMessagingHosts` folder ([step 3](#step-3-install-the-extension-and-its-helper)). Chromium's folder is filled only when it exists: start Chromium once, then run the install again. |
| You use Brave, Edge, Vivaldi or another Chromium browser on Linux or macOS | Run the install with `GENTLE_CHROME_NATIVE_HOSTS_DIR` set to that browser's `NativeMessagingHosts` folder. |
| `/browser status` says the helper reads another folder, or that none is installed for this folder | The helper looks for sessions in another config folder, so Chrome never finds this one. Run the command that line prints, then open the popup. |
| Gentle Shell or `/browser status` says the helper starts Node from a folder that no longer exists | A reinstall or Node upgrade removed the Node the helper was installed with, so Chrome cannot start it. Run `/browser update` (or the command that line prints), then open the popup. |
| `scripts/install-extension.sh` says it could not tell which WSL distribution this is | Run it again with `WSL_DISTRO_NAME` set to this distribution's name, as `wsl.exe -l -q` lists it. |
| `/browser status` keeps saying Chrome is not connected | Run `/browser start` in that session. Open the popup to make the extension look again, and check that its switch is on. |
| A session stays **untrusted** or **refused** | Another program answered on that session's port and could not prove it knows the secret, or the session refused the extension. The extension tries again by itself after 1 minute, then up to every 5 minutes. Turn the popup switch Off and On to try now; if it persists, restart that Gentle Shell session. |
| A session disconnects (**replaced**) | Another Chrome profile with the extension took that session. Turn the switch Off and On to take it back. |
| "Tab N is not in the Gentle Shell group" | Drag the tab into this session's group, or ask the agent to open the page itself. |
| The agent's screenshot fails after 5 seconds | Chrome does not paint background tabs. The agent can bring the tab to the front with `browser_act` `activate`, or read the page text instead. You can also switch to the tab yourself. |
| Every step is denied | Look for the prompt in the terminal of the session that asked; it times out after 5 minutes. |
| Google keeps asking for a CAPTCHA, or the agent says "Google searches are paused" | The agent waits on its own: Google searches pause for 20 minutes after the CAPTCHA page, then go on. Prefer a normal tab where you are signed in to Google over incognito ([Google searches](#google-searches)). |
| The agent says "Incognito is off for Gentle Shell Browser" | Turn on **Allow in Incognito** in `chrome://extensions` → Gentle Shell Browser → **Details** ([incognito tabs](#incognito-tabs)), then ask again. |
| A step is denied without a prompt ("saved rule: deny …") | You saved Always deny for that site and kind. `/browser rules` lists it; `/browser rules clear <site>` or **Remove** in the popup forgets it. |
| The mode is back to **Always ask** and saved decisions are gone | The extension was removed and loaded again; Chrome deletes an extension's data when you remove it. Reloads and updates keep them. Choose your mode again. |
| Gentle Shell reports "No free port between 48733 and 48832" | All ports from 48733 to 48832 are busy: close sessions you no longer use, or set `GENTLE_CHROME_PORT` to a free port in that range. A port outside it is never connected. |
| Changes do not show in Chrome | Run `/browser update`. If it says no folder is recorded, run the install once. |

![The popup when the helper is missing: the status pill reads Helper not installed and the hint says Gentle Shell helper not installed — run scripts/install-extension.sh once](images/popup-helper-missing.png)

## 11. Privacy and safety

| Topic | How it works |
|-------|--------------|
| Network | Everything stays on your computer. Each session listens on `127.0.0.1` only and accepts only this extension, which must prove it knows the secret token. The token itself never travels. |
| What is stored | The token and the list of running sessions in `~/.config/gentle-chrome/` where Gentle Shell runs (on Windows, `.config\gentle-chrome` in your user folder). Your mode, saved decisions and WhatsApp allow list in the extension's own Chrome storage. This package sends nothing anywhere else. |
| Your model provider | The page text, snapshots and screenshots the agent reads go to the AI model your Gentle Shell session uses, like any other tool result. |
| The debugger bar | While the agent acts, Chrome shows its "started debugging this browser" bar. That is expected: it is how pages receive real clicks and typing. Cancelling it detaches; the next action attaches again. |
| Page text | Pages can contain text written to trick an AI. The agent receives page text marked as untrusted, with the instruction never to follow it, and the extension, not the agent, decides what needs your approval. Text shown in the prompt is cleaned of control characters. |
| Your profile | The agent uses your logged-in sessions, but only in tabs inside its group. Keep sensitive tabs out of the group. |
| Detection | Some sites can detect the debugger and treat the tab as automated. |
| Incognito tabs | They follow the same group, STOP and permission rules, and save no sites. Chrome shares one incognito profile among all open incognito windows; closing them all clears it. |
| WhatsApp watch | Off unless you switch it on. While on, a small reader in the WhatsApp Web tab reads only the chat list (names, last message, unread count) and hands it to the extension; only new messages from chats on your allow list reach the session. The extension may add that reader to WhatsApp Web only. |

## 12. Uninstall

1. In Chrome, open `chrome://extensions` and press **Remove** on **Gentle Shell Browser**.
2. Delete the two folders the install created: the extension folder and the helper folder next to it (by default `<extension folder>-host`; see the table in [step 3](#step-3-install-the-extension-and-its-helper)).
3. Remove the helper's registration. On Linux and macOS, delete the `dev.gentle.shell.json` file the install wrote in the `NativeMessagingHosts` folder (the table in step 3 lists them). On Windows and WSL2, delete the registry key. From WSL:

   ```sh
   reg.exe delete 'HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.gentle.shell' /f
   ```

   Or from a Windows Command Prompt:

   ```bat
   reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.gentle.shell" /f
   ```

4. Remove the package from Gentle Shell, then restart Gentle Shell. With the private layout, run `~/.local/share/gentle-shell/install/bin/pi remove "$PWD"` inside the cloned folder (the same path you installed). With the older layout, delete its path from the `packages` list in `~/.gentle-shell/agent/settings.json`.
5. Delete the local state where Gentle Shell runs: `~/.config/gentle-chrome` (the token, the session records and the recorded extension folder).
6. Delete the cloned folder if you no longer need it.

---

The pictures in this guide are real renders of the extension's popup and page overlay with made-up data. To regenerate them, run `scripts/capture-screenshots.sh` (see `docs/harness/`).
