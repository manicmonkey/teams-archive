import { chromium } from "playwright";
import fs from "fs";

const OUTPUT_FILE = "teams_messages.json";
const LOGIN_WAIT = 30000;
const CHAT_LOAD_WAIT = 3000;
const SCROLL_WAIT = 1500;
const MAX_SCROLLS = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Load previously archived data for dedup/append
function loadExisting() {
  if (!fs.existsSync(OUTPUT_FILE)) return { conversations: [], archived: new Set() };
  try {
    const data = JSON.parse(fs.readFileSync(OUTPUT_FILE, "utf-8"));
    const archived = new Set(data.filter((c) => c._chatValue).map((c) => c._chatValue));
    return { conversations: data, archived };
  } catch {
    return { conversations: [], archived: new Set() };
  }
}

// Scroll the sidebar and collect all visible chat items incrementally
async function collectChatItems(page, sidebar) {
  const collected = new Map();

  // Scroll to top
  await sidebar.evaluate((el) => (el.scrollTop = 0));
  await sleep(500);

  let noNewCount = 0;
  for (let i = 0; i < 300; i++) {
    const visible = await page.evaluate(() => {
      const items = document.querySelectorAll('[role="treeitem"][data-testid="list-item"]');
      return [...items].map((item) => ({
        value: item.getAttribute("data-fui-tree-item-value") || "",
        text: item.textContent?.trim().substring(0, 200) || "",
      }));
    });

    let newFound = 0;
    for (const item of visible) {
      if (item.value && !collected.has(item.value)) {
        collected.set(item.value, item.text);
        newFound++;
      }
    }

    if (newFound > 0) {
      noNewCount = 0;
    } else {
      noNewCount++;
      if (noNewCount >= 8) break;
    }

    await sidebar.evaluate((el) => el.scrollBy(0, 300));
    await sleep(400);
  }

  return collected;
}

// Extract messages from the currently open conversation
async function extractMessages(page) {
  const viewport = page.locator('[data-tid="message-pane-list-viewport"]');
  if (!(await viewport.count())) return null;

  // Scroll up to load full history
  let scrollCount = 0;
  let prevMsgCount = 0;
  let stableCount = 0;

  for (let s = 0; s < MAX_SCROLLS; s++) {
    await viewport.evaluate((el) => el.scrollTo(0, 0));
    await sleep(SCROLL_WAIT);

    const msgCount = await page.locator("#chat-pane-list > div").count();
    if (msgCount === prevMsgCount) {
      stableCount++;
      if (stableCount >= 3) break;
    } else {
      stableCount = 0;
    }
    prevMsgCount = msgCount;
    scrollCount++;

    if (scrollCount % 20 === 0) {
      console.log(`    Scrolled ${scrollCount} times, ${msgCount} items loaded...`);
    }
  }

  return page.evaluate(() => {
    const list = document.getElementById("chat-pane-list");
    if (!list) return [];

    return [...list.children].map((child) => {
      const authorEl = child.querySelector('[data-tid="message-author-name"]');
      const timeEl = child.querySelector("time");

      if (!authorEl && !timeEl) {
        const divider = child.querySelector(".fui-Divider");
        if (divider) return { type: "date_separator", text: child.textContent?.trim() || "" };
        return null;
      }

      const author = authorEl?.textContent?.trim() || null;
      const datetime = timeEl?.getAttribute("datetime") || null;
      const timeText = timeEl?.textContent?.trim() || null;
      const isMyMessage = !!child.querySelector(".fui-ChatMyMessage");

      const msgContainer = child.querySelector(".fui-ChatMyMessage, .fui-ChatMessage");
      let bodyText = "";
      if (msgContainer) {
        const bodyDiv = msgContainer.querySelector('[data-tid="chat-pane-message"]');
        if (bodyDiv) {
          bodyText = bodyDiv.textContent?.trim() || "";
        } else {
          const cloned = msgContainer.cloneNode(true);
          cloned.querySelectorAll('[data-tid="message-author-name"]').forEach((e) => e.remove());
          cloned.querySelectorAll("time").forEach((e) => e.remove());
          bodyText = cloned.textContent?.trim() || "";
        }
      }

      const reactions = [];
      for (const r of child.querySelectorAll('[class*="reaction"]')) {
        const emoji =
          r.querySelector('[class*="emoji"]')?.textContent?.trim() ||
          r.textContent?.trim() || "";
        if (emoji) reactions.push(emoji);
      }

      const quoteEl = child.querySelector('[class*="quote"], [class*="reference"]');
      const images = [...child.querySelectorAll("img:not([class*='emoji']):not([class*='avatar'])")];
      const attachments = images
        .filter((img) => img.src && !img.src.includes("avatar") && !img.src.includes("presence"))
        .map((img) => ({ src: img.src, alt: img.alt || "" }));

      const links = [...child.querySelectorAll("a[href]")]
        .filter((a) => !a.closest('[data-tid="message-author-name"]'))
        .map((a) => ({ href: a.href, text: a.textContent?.trim() || "" }));

      return {
        type: "message",
        author,
        isMyMessage,
        datetime,
        timeText,
        body: bodyText,
        reactions: reactions.length > 0 ? reactions : undefined,
        quotedText: quoteEl?.textContent?.trim() || undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        links: links.length > 0 ? links : undefined,
      };
    }).filter(Boolean);
  });
}

// Click a chat item by its tree-item-value, scrolling sidebar if needed
async function clickChatItem(page, sidebar, value) {
  // Try clicking directly if visible
  const tryClick = async () => {
    return page.evaluate((val) => {
      const items = document.querySelectorAll('[role="treeitem"]');
      for (const el of items) {
        if (el.getAttribute("data-fui-tree-item-value") === val) {
          el.scrollIntoView({ block: "center" });
          el.click();
          return true;
        }
      }
      return false;
    }, value);
  };

  if (await tryClick()) return true;

  // Scroll from top to find it
  await sidebar.evaluate((el) => (el.scrollTop = 0));
  await sleep(300);

  for (let s = 0; s < 300; s++) {
    if (await tryClick()) return true;
    await sidebar.evaluate((el) => el.scrollBy(0, 300));
    await sleep(300);
  }

  return false;
}

async function main() {
  const { conversations: allConversations, archived: alreadyArchived } = loadExisting();
  if (allConversations.length > 0) {
    console.log(`Loaded ${allConversations.length} previously archived conversations (${alreadyArchived.size} with dedup keys).`);
  }

  const browser = await chromium.launch({
    headless: false,
    args: ["--start-maximized"],
  });

  const context = await browser.newContext({
    viewport: null,
    storageState: fs.existsSync("auth.json") ? "auth.json" : undefined,
  });

  const page = await context.newPage();
  await page.goto("https://teams.microsoft.com/v2/");

  console.log("\n=== Microsoft Teams Message Archiver ===");
  console.log(`Waiting ${LOGIN_WAIT / 1000}s for Teams to load...\n`);
  await sleep(LOGIN_WAIT);
  await context.storageState({ path: "auth.json" });
  console.log("Auth state saved.\n");

  // Make sure we're on the Chat tab
  const chatButton = page.locator('button[aria-label*="Chat"]').first();
  await chatButton.click();
  await sleep(2000);

  const sidebar = page.locator('[data-tid="simple-collab-dnd-rail"]');

  // Collect chats from each filter section, tracking which filter they belong to
  const allChatItems = new Map(); // value -> { text, filter }

  const filterButtons = [
    { name: "default", testid: null },
    { name: "Chats", testid: "simple-collab-left-rail-sticky-filter-toggle-button-NON_MEETING_CHATS" },
    { name: "Meeting chats", testid: "simple-collab-left-rail-sticky-filter-toggle-button-MEETINGS" },
  ];

  // Expand filter pills if there's an expand button
  const expandBtn = page.locator('[data-testid="simple-collab-left-rail-sticky-filter-collapse-expand-filters-button"]');
  if (await expandBtn.count()) {
    try { await expandBtn.click({ timeout: 3000 }); await sleep(500); } catch {}
  }

  for (const filter of filterButtons) {
    console.log(`\n=== Collecting from "${filter.name}" section ===`);

    if (filter.testid) {
      const btn = page.locator(`[data-testid="${filter.testid}"]`);
      if (await btn.count()) {
        try {
          await btn.click({ force: true, timeout: 5000 });
          await sleep(1500);
        } catch (e) {
          console.log(`  Could not click filter: ${e.message.substring(0, 80)}`);
          continue;
        }
      } else {
        console.log(`  Filter button not found, skipping.`);
        continue;
      }
    }

    const items = await collectChatItems(page, sidebar);
    let newCount = 0;
    for (const [value, text] of items) {
      if (!allChatItems.has(value)) {
        allChatItems.set(value, { text, filter: filter.name, filterTestid: filter.testid });
        newCount++;
      }
    }
    console.log(`  Found ${items.size} items (${newCount} new)`);

    // Deactivate the filter
    if (filter.testid) {
      const btn = page.locator(`[data-testid="${filter.testid}"]`);
      try { await btn.click({ force: true, timeout: 5000 }); await sleep(1000); } catch {}
    }
  }

  // Filter out already-archived
  const chatItems = [...allChatItems.entries()]
    .map(([value, info]) => ({ value, ...info }))
    .filter((c) => !alreadyArchived.has(c.value));

  console.log(`\nTotal unique chats found: ${allChatItems.size}`);
  console.log(`Already archived: ${allChatItems.size - chatItems.length}`);
  console.log(`To process: ${chatItems.length}\n`);

  // Process each chat, grouped by filter to minimize filter toggling
  let processed = 0;
  let activeFilter = null; // currently active filter testid

  // Sort so items from same filter are adjacent
  chatItems.sort((a, b) => (a.filter || "").localeCompare(b.filter || ""));

  for (let ci = 0; ci < chatItems.length; ci++) {
    const chatInfo = chatItems[ci];
    const chatName = chatInfo.text.split(/\d{2}\/\d{2}/)[0].trim();
    console.log(`\n[${ci + 1}/${chatItems.length}] Opening: ${chatName} (${chatInfo.filter})`);

    // Activate the right filter if needed
    if (chatInfo.filterTestid !== activeFilter) {
      // Deactivate current filter
      if (activeFilter) {
        const oldBtn = page.locator(`[data-testid="${activeFilter}"]`);
        if (await oldBtn.count()) { try { await oldBtn.click({ force: true, timeout: 5000 }); await sleep(800); } catch {} }
      }
      // Activate new filter
      if (chatInfo.filterTestid) {
        const newBtn = page.locator(`[data-testid="${chatInfo.filterTestid}"]`);
        if (await newBtn.count()) { try { await newBtn.click({ force: true, timeout: 5000 }); await sleep(1000); } catch {} }
      }
      activeFilter = chatInfo.filterTestid;
    }

    const clicked = await clickChatItem(page, sidebar, chatInfo.value);
    if (!clicked) {
      console.log(`  SKIP: Could not find chat item after scrolling`);
      continue;
    }

    await sleep(CHAT_LOAD_WAIT);

    // Get conversation metadata
    const convMeta = await page.evaluate(() => {
      const title = document.querySelector('[data-tid="chat-title"]')?.textContent?.trim() || "";
      const participants = [...document.querySelectorAll('[data-tid^="participant-"]')]
        .map((p) => p.textContent?.trim())
        .filter(Boolean);
      return { title, participants };
    });

    console.log(`  Title: ${convMeta.title || chatName}`);
    console.log(`  Participants: ${convMeta.participants.join(", ") || "unknown"}`);

    console.log(`  Loading message history...`);
    const messages = await extractMessages(page);
    if (!messages) {
      console.log(`  SKIP: No message pane found`);
      continue;
    }

    const msgOnly = messages.filter((m) => m.type === "message");
    const myMsgCount = msgOnly.filter((m) => m.isMyMessage).length;
    console.log(`  Extracted ${msgOnly.length} messages (${myMsgCount} sent by you)`);

    allConversations.push({
      _chatValue: chatInfo.value,
      chatName: convMeta.title || chatName,
      participants: convMeta.participants,
      messageCount: msgOnly.length,
      messages,
    });

    processed++;

    if (processed % 5 === 0) {
      fs.writeFileSync(OUTPUT_FILE, JSON.stringify(allConversations, null, 2));
      console.log(`  [Progress saved: ${allConversations.length} total chats]`);
    }
  }

  // Final save
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(allConversations, null, 2));

  const totalMsgs = allConversations.reduce((s, c) => s + c.messageCount, 0);
  const myMsgs = allConversations.reduce(
    (s, c) => s + c.messages.filter((m) => m.isMyMessage).length,
    0
  );

  console.log(`\n=== Archive Complete ===`);
  console.log(`Conversations: ${allConversations.length}`);
  console.log(`Total messages: ${totalMsgs}`);
  console.log(`Your messages: ${myMsgs}`);
  console.log(`Output: ${OUTPUT_FILE}`);

  await sleep(5000);
  await browser.close();
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
