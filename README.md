# teams-archive

Archive your Microsoft Teams chat messages to a local JSON file using Playwright browser automation.

Teams doesn't offer a bulk export for chat messages, so this tool drives the web UI directly — opening each conversation, scrolling to load full history, and extracting every message with metadata.

## What you get

A `teams_messages.json` file containing all your conversations, where each message includes:

- **author** — who sent it
- **isMyMessage** — whether you sent it
- **datetime** — ISO 8601 timestamp
- **body** — message text
- **reactions** — emoji reactions (if any)
- **attachments** — images/files (if any)
- **links** — URLs shared in the message (if any)
- **quotedText** — quoted/referenced message text (if any)

Conversations include the chat name and participant list.

## Setup

```bash
npm install
```

This installs Playwright and downloads Chromium automatically.

## Usage

```bash
npm run scrape
```

1. A browser window opens to `teams.microsoft.com`
2. Log in to your Teams account (you have 30 seconds)
3. The script automatically navigates through your chats and extracts messages
4. Progress is saved every 5 conversations to `teams_messages.json`

On subsequent runs, the script skips already-archived conversations and appends new ones. Your login session is cached in `auth.json` so you typically only need to log in once.

## How it works

The scraper cycles through three sidebar views to find all conversations:

- **Default view** — recent/pinned chats
- **Chats filter** — all 1:1 and group chats
- **Meeting chats filter** — all meeting conversation threads

For each conversation it scrolls up to load the full message history, then extracts messages from the DOM.

## Configuration

Timing constants at the top of `scrape.mjs` can be adjusted if the script moves too fast for your connection:

| Constant | Default | Description |
|---|---|---|
| `LOGIN_WAIT` | 30000ms | Time to wait for login before scraping starts |
| `CHAT_LOAD_WAIT` | 3000ms | Wait after clicking a chat for messages to load |
| `SCROLL_WAIT` | 1500ms | Wait between scroll-up actions when loading history |
| `MAX_SCROLLS` | 200 | Maximum scroll attempts per conversation |

## Limitations

- Only archives chat messages visible in the Teams web UI — not channel posts (yet)
- Teams virtualizes its DOM, so very old messages may require many scrolls to load
- Microsoft may change the Teams web UI at any time, which could break selectors
- The `participants` field is only populated for 1:1 chats; for group/meeting chats, participants can be identified from the `author` field on individual messages

## License

MIT
