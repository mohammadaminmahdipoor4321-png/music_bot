let schemaReady = false;

function getDb(env) {
  const db = env.DB || env.QAMBAD;
  if (!db) throw new Error("دیتابیس متصل نیست (DB یا QAMBAD پیدا نشد).");
  return db;
}

function toEnglishDigits(str) {
  return String(str)
    .replace(/[۰-۹]/g, (d) => "0123456789"["۰۱۲۳۴۵۶۷۸۹".indexOf(d)])
    .replace(/[٠-٩]/g, (d) => "0123456789"["٠١٢٣٤٥٦٧٨٩".indexOf(d)]);
}

function getTehranNow() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    timeStr: `${map.hour}:${map.minute}`,
  };
}

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        first_name TEXT,
        username TEXT,
        is_active INTEGER DEFAULT 1,
        last_sent_song_id INTEGER DEFAULT 0,
        joined_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS songs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id TEXT NOT NULL,
        file_type TEXT NOT NULL,
        title TEXT,
        caption TEXT,
        is_sent INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `),
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('daily_time', '09:00')"),
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('last_broadcast_date', '')"),
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('active_song_id', '')"),
  ]);
  schemaReady = true;
}

async function getSetting(db, key, fallback = "") {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : fallback;
}

async function setSetting(db, key, value) {
  await db
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
    .bind(key, String(value))
    .run();
}

async function tgCall(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function sendSongToUser(token, chatId, song) {
  const method = song.file_type === "voice" ? "sendVoice" : "sendAudio";
  const payload = {
    chat_id: chatId,
    [song.file_type === "voice" ? "voice" : "audio"]: song.file_id,
  };
  if (song.caption) payload.caption = song.caption;
  return tgCall(token, method, payload);
}

async function processBatch(env, db, songId) {
  const BOT_TOKEN = env.BOT_TOKEN;
  const ADMIN_ID = String(env.ADMIN_ID || "").trim();

  const song = await db.prepare("SELECT * FROM songs WHERE id = ?").bind(songId).first();
  if (!song) {
    await setSetting(db, "active_song_id", "");
    return;
  }

  const totalActiveRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM users WHERE is_active = 1")
    .first();
  if (!totalActiveRow || totalActiveRow.cnt === 0) {
    await setSetting(db, "active_song_id", "");
    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: ADMIN_ID,
      text: "ℹ️ هنوز هیچ کاربر فعالی ربات را استارت نکرده است؛ آهنگ در صف باقی ماند.",
    });
    return;
  }

  const { results: batchUsers } = await db
    .prepare("SELECT user_id FROM users WHERE is_active = 1 AND last_sent_song_id != ? LIMIT 40")
    .bind(song.id)
    .all();

  const statements = [];
  let batchSuccess = 0;
  let batchFail = 0;

  for (const row of batchUsers) {
    try {
      const resp = await sendSongToUser(BOT_TOKEN, row.user_id, song);
      if (resp.ok) {
        batchSuccess++;
        statements.push(
          db.prepare("UPDATE users SET last_sent_song_id = ? WHERE user_id = ?").bind(song.id, row.user_id)
        );
      } else if (resp.error_code === 403 || resp.error_code === 400) {
        batchFail++;
        statements.push(
          db.prepare("UPDATE users SET is_active = 0 WHERE user_id = ?").bind(row.user_id)
        );
      } else {
        batchFail++;
      }
    } catch {
      batchFail++;
    }
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }

  const remRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM users WHERE is_active = 1 AND last_sent_song_id != ?")
    .bind(song.id)
    .first();

  if (!remRow || remRow.cnt === 0) {
    await db.prepare("UPDATE songs SET is_sent = 1 WHERE id = ?").bind(song.id).run();
    await setSetting(db, "active_song_id", "");

    const sentTotal = await db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE is_active = 1 AND last_sent_song_id = ?")
      .bind(song.id)
      .first();
    const queueLeft = await db
      .prepare("SELECT COUNT(*) AS cnt FROM songs WHERE is_sent = 0")
      .first();

    let report =
      `✅ ارسال آهنگ با موفقیت کامل شد!\n` +
      `🎵 عنوان: ${song.title}\n` +
      `📤 ارسال‌شده در این نوبت: ${sentTotal ? sentTotal.cnt : batchSuccess} نفر\n` +
      `📥 آهنگ‌های باقی‌مانده در صف: ${queueLeft ? queueLeft.cnt : 0}`;

    if (!queueLeft || queueLeft.cnt === 0) {
      report += `\n\n🔔 صف آهنگ‌ها خالی شد. برای فردا یک آهنگ جدید بفرستید.`;
    }

    await tgCall(BOT_TOKEN, "sendMessage", { chat_id: ADMIN_ID, text: report });
  }
}

async function handleScheduled(env) {
  const db = getDb(env);
  await ensureSchema(db);

  const BOT_TOKEN = env.BOT_TOKEN;
  const ADMIN_ID = String(env.ADMIN_ID || "").trim();

  const activeSongId = await getSetting(db, "active_song_id", "");
  if (activeSongId) {
    await processBatch(env, db, Number(activeSongId));
    return;
  }

  const { dateStr, timeStr } = getTehranNow();
  const lastDate = await getSetting(db, "last_broadcast_date", "");
  const dailyTime = await getSetting(db, "daily_time", "09:00");

  if (lastDate === dateStr || timeStr < dailyTime) {
    return;
  }

  const nextSong = await db
    .prepare("SELECT * FROM songs WHERE is_sent = 0 ORDER BY id ASC LIMIT 1")
    .first();

  await setSetting(db, "last_broadcast_date", dateStr);

  if (!nextSong) {
    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: ADMIN_ID,
      text: "⚠️ ساعت ارسال آهنگ روزانه رسید ولی صف آهنگ‌ها خالی است! لطفاً یک آهنگ برای ربات بفرستید.",
    });
    return;
  }

  await setSetting(db, "active_song_id", String(nextSong.id));
  await processBatch(env, db, nextSong.id);
}

async function handleUpdate(update, env) {
  const msg = update.message;
  if (!msg || !msg.from) return;

  const db = getDb(env);
  await ensureSchema(db);

  const BOT_TOKEN = env.BOT_TOKEN;
  const ADMIN_ID = String(env.ADMIN_ID || "").trim();
  const userId = String(msg.from.id);
  const isAdmin = userId === ADMIN_ID;
  const text = (msg.text || "").trim();

  if (text.startsWith("/start")) {
    await db
      .prepare(`
        INSERT INTO users (user_id, first_name, username, is_active)
        VALUES (?, ?, ?, 1)
        ON CONFLICT(user_id) DO UPDATE SET
          first_name = excluded.first_name,
          username = excluded.username,
          is_active = 1
      `)
      .bind(userId, msg.from.first_name || "دوست", msg.from.username || "")
      .run();

    const dailyTime = await getSetting(db, "daily_time", "09:00");
    let reply =
      `سلام ${msg.from.first_name || "عزیز"}! 🎶\n\n` +
      `عضویت شما با موفقیت ثبت شد. از این به بعد هر روز حوالی ساعت ${dailyTime} یک آهنگ جدید برایتان ارسال می‌شود.\n\n` +
      `هر زمان خواستید دریافت آهنگ متوقف شود دستور /stop را بفرستید.`;

    if (isAdmin) {
      reply += `\n\n👑 شما مدیر ربات هستید. برای مدیریت دستور /admin را بزنید.`;
    }
    await tgCall(BOT_TOKEN, "sendMessage", { chat_id: userId, text: reply });
    return;
  }

  if (text.startsWith("/stop")) {
    await db.prepare("UPDATE users SET is_active = 0 WHERE user_id = ?").bind(userId).run();
    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: userId,
      text: "اشتراک شما متوقف شد. هر زمان خواستید دوباره /start را بزنید.",
    });
    return;
  }

  if (!isAdmin) return;

  if (msg.audio || msg.voice) {
    const fileId = msg.audio ? msg.audio.file_id : msg.voice.file_id;
    const fileType = msg.audio ? "audio" : "voice";
    const title = msg.audio
      ? msg.audio.title || msg.audio.file_name || "آهنگ روز"
      : "پیام صوتی";
    const caption = msg.caption || "";

    await db
      .prepare("INSERT INTO songs (file_id, file_type, title, caption) VALUES (?, ?, ?, ?)")
      .bind(fileId, fileType, title, caption)
      .run();

    const qRow = await db.prepare("SELECT COUNT(*) AS cnt FROM songs WHERE is_sent = 0").first();
    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: userId,
      text: `✅ «${title}» به صف ارسال اضافه شد.\n📥 آهنگ‌های منتظر در صف: ${qRow ? qRow.cnt : 1}`,
    });
    return;
  }

  if (text === "/admin") {
    const total = await db.prepare("SELECT COUNT(*) AS cnt FROM users").first();
    const active = await db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE is_active = 1").first();
    const queued = await db.prepare("SELECT COUNT(*) AS cnt FROM songs WHERE is_sent = 0").first();
    const dailyTime = await getSetting(db, "daily_time", "09:00");

    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: userId,
      text:
        `🎛 پنل مدیریت ربات\n\n` +
        `⏰ ساعت ارسال روزانه: ${dailyTime} (به وقت تهران)\n` +
        `👥 کل کاربران: ${total ? total.cnt : 0}\n` +
        `🟢 کاربران فعال: ${active ? active.cnt : 0}\n` +
        `📥 آهنگ‌های در صف: ${queued ? queued.cnt : 0}\n\n` +
        `📌 نحوه افزودن آهنگ:\n` +
        `کافیست یک فایل صوتی (آهنگ یا ویس) را با متن دلخواه همین‌جا بفرستید یا فوروارد کنید.\n\n` +
        `دستورات:\n` +
        `/set_time 09:30 — تغییر ساعت ارسال\n` +
        `/test_song — تست آهنگ بعدی فقط برای خودتان\n` +
        `/send_now — ارسال فوری آهنگ بعدی برای همه\n` +
        `/clear_queue — پاک کردن صف آهنگ‌ها\n` +
        `/stats — آمار لحظه‌ای`,
    });
    return;
  }

  if (text === "/stats") {
    const total = await db.prepare("SELECT COUNT(*) AS cnt FROM users").first();
    const active = await db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE is_active = 1").first();
    const queued = await db.prepare("SELECT COUNT(*) AS cnt FROM songs WHERE is_sent = 0").first();
    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: userId,
      text:
        `📊 آمار ربات:\n` +
        `کل کاربران: ${total ? total.cnt : 0}\n` +
        `کاربران فعال: ${active ? active.cnt : 0}\n` +
        `غیرفعال/بلاک: ${(total ? total.cnt : 0) - (active ? active.cnt : 0)}\n` +
        `آهنگ‌های در صف: ${queued ? queued.cnt : 0}`,
    });
    return;
  }

  if (text.startsWith("/set_time")) {
    const rawArg = toEnglishDigits(text.replace("/set_time", "").trim());
    const match = rawArg.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      await tgCall(BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "❌ فرمت اشتباه است. مثال صحیح:\n/set_time 09:30",
      });
      return;
    }
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      await tgCall(BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "❌ ساعت نامعتبر است (باید بین 00:00 تا 23:59 باشد).",
      });
      return;
    }
    const normalized = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    await setSetting(db, "daily_time", normalized);
    await tgCall(BOT_TOKEN, "sendMessage", {
      chat_id: userId,
      text: `✅ ساعت ارسال روزانه به ${normalized} (به وقت ایران) تغییر یافت.`,
    });
    return;
  }

  if (text === "/test_song") {
    const nextSong = await db
      .prepare("SELECT * FROM songs WHERE is_sent = 0 ORDER BY id ASC LIMIT 1")
      .first();
    if (!nextSong) {
      await tgCall(BOT_TOKEN, "sendMessage", { chat_id: userId, text: "صف آهنگ‌ها خالی است." });
      return;
    }
    await tgCall(BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🎧 پیش‌نمایش آهنگ بعدی:" });
    await sendSongToUser(BOT_TOKEN, userId, nextSong);
    return;
  }

  if (text === "/send_now") {
    const activeSongId = await getSetting(db, "active_song_id", "");
    if (activeSongId) {
      await tgCall(BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "⏳ ارسال آهنگ فعلی در حال انجام است، ادامه ارسال را اجرا می‌کنم...",
      });
      await processBatch(env, db, Number(activeSongId));
      return;
    }
    const nextSong = await db
      .prepare("SELECT * FROM songs WHERE is_sent = 0 ORDER BY id ASC LIMIT 1")
      .first();
    if (!nextSong) {
      await tgCall(BOT_TOKEN, "sendMessage", {
        chat_id: userId,
        text: "صف آهنگ‌ها خالی است! اول یک آهنگ بفرستید.",
      });
      return;
    }
    await tgCall(BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🚀 در حال ارسال فوری..." });
    await setSetting(db, "active_song_id", String(nextSong.id));
    await processBatch(env, db, nextSong.id);
    return;
  }

  if (text === "/clear_queue") {
    await db.prepare("DELETE FROM songs WHERE is_sent = 0").run();
    await setSetting(db, "active_song_id", "");
    await tgCall(BOT_TOKEN, "sendMessage", { chat_id: userId, text: "🗑 صف آهنگ‌های منتظر پاک شد." });
    return;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const WEBHOOK_SECRET = String(env.WEBHOOK_SECRET || "").trim();

    if (url.pathname === "/setup") {
      if (!WEBHOOK_SECRET || url.searchParams.get("secret") !== WEBHOOK_SECRET) {
        return new Response("رمز اشتباه است", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      const db = getDb(env);
      await ensureSchema(db);
      const res = await tgCall(env.BOT_TOKEN, "setWebhook", {
        url: `${url.origin}/webhook`,
        secret_token: WEBHOOK_SECRET,
        allowed_updates: ["message"],
      });
      if (!res.ok) {
        return new Response("خطا در اتصال به تلگرام: " + JSON.stringify(res), {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      await tgCall(env.BOT_TOKEN, "sendMessage", {
        chat_id: String(env.ADMIN_ID).trim(),
        text: "✅ ربات با موفقیت به کلودفلر متصل شد!\nدستور /admin را بزنید تا پنل مدیریت باز شود.",
      });
      return new Response("✅ ربات با موفقیت فعال شد! برگردید به تلگرام.", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!WEBHOOK_SECRET || headerSecret !== WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const update = await request.json();
      ctx.waitUntil(
        handleUpdate(update, env).catch((err) => console.error("Webhook error:", err))
      );
      return new Response("OK", { status: 200 });
    }

    return new Response("ربات فعال است.", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      handleScheduled(env).catch((err) => console.error("Cron error:", err))
    );
  },
};
