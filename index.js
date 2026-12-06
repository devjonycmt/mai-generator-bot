require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const { generateCaseVariation, normalizeEmail } = require("./emailGenerator");
const {
  ensureUser,
  setUserBaseEmail,
  getUserByTelegramId,
  getUsersPaginated,
  getAllActiveUserIds,
  createGeneratedEmailRecord,
  getUserRecentEmails,
  getUserRecentOtpLogs,
  getUserCounts,
  getStats,
  setUserRole,
  setUserBlocked,
} = require("./supabaseClient");
const { pollInboxForOtps } = require("./gmailOtpWatcher");

const botName = process.env.BOT_NAME || "NEXA Mail OTP Bot";
const bot = new TelegramBot(process.env.BOT_TOKEN, {
  polling: {
    interval: 1000,
    autoStart: true,
    params: {
      timeout: 30,
    },
  },
});
const forwardTargetMail = process.env.BASE_GMAIL || "jonypay431@gmail.com";

const awaitingEmailInput = new Set();
const awaitingBroadcastInput = new Set();
const refreshCooldown = new Map();

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

bot.on("polling_error", (err) => {
  const code = err?.code || err?.message || "";
  if (
    String(code).includes("ECONNRESET") ||
    String(code).includes("ETIMEDOUT") ||
    String(code).includes("EAI_AGAIN") ||
    String(code).includes("ECONNABORTED")
  ) {
    console.warn(
      "⚠️ Telegram network hiccup (retrying automatically):",
      err.message,
    );
    return;
  }
  console.error("❌ Telegram polling error:", err.message || err);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

function mainKeyboard(isAdmin) {
  const rows = [
    [{ text: "✨ Generate Mail" }, { text: "📬 My Mails" }],
    [{ text: "🔄 Refresh OTP" }, { text: "✉️ Set My Gmail" }],
    [{ text: "📖 Forwarding Guide" }],
  ];

  if (isAdmin) {
    rows.push([{ text: "🛡️ Admin Dashboard" }, { text: "⚡ Bulk Gen (5)" }]);
  }

  return {
    reply_markup: {
      keyboard: rows,
      resize_keyboard: true,
    },
  };
}

function sendForwardingGuide(chatId) {
  const guideText =
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📖 <b>${escapeHtml(botName)}</b>\n` +
    `<i>Forwarding &amp; Setup Guide</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `<b>১. নিজের Gmail সেট করুন</b>\n` +
    `<i>✉️ Set My Gmail</i> চাপুন অথবা লিখুন:\n` +
    `<code>/setmail yourmail@gmail.com</code>\n\n` +
    `<b>২. Gmail Forwarding চালু করুন</b>\n` +
    `• পার্সোনাল Gmail খুলুন → <b>Settings</b> → <b>See all settings</b>\n` +
    `• <b>Forwarding and POP/IMAP</b> → <b>Add a forwarding address</b>\n` +
    `• নিচের ঠিকানাটি কপি করে দিন:\n` +
    `  <code>${escapeHtml(forwardTargetMail)}</code>\n` +
    `• <b>Next</b> → <b>Proceed</b> → <b>OK</b> চাপুন\n\n` +
    `<b>৩. Confirmation Link দিয়ে Verify করুন</b>\n` +
    `• রিকোয়েস্ট পাঠালেই <b>বটে Confirmation Link</b> চলে আসবে\n` +
    `• লিংকটি কপি করে ব্রাউজারে ওপেন করে <b>Confirm</b> করুন\n` +
    `• এরপর <b>Forward a copy of incoming mail to</b> সিলেক্ট করে <b>Save Changes</b> দিন\n\n` +
    `<b>৪. Mail Generate ও OTP রিসিভ</b>\n` +
    `• <b>✨ Generate Mail</b> চাপলে Case Variation তৈরি হবে\n` +
    `• OTP এলে সাথে সাথে বটে পাবেন এবং <b>📬 My Mails</b> থেকে হিস্ট্রি দেখবেন\n\n` +
    `💡 <i>টিপস: মোবাইলে ব্রাউজারে <b>Desktop site</b> অন করে Gmail খুললে সেটিংস সহজে পাওয়া যায়।</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━`;

  return bot.sendMessage(chatId, guideText, {
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function promptBroadcastMessage(chatId, adminId) {
  awaitingBroadcastInput.add(Number(adminId));
  return bot.sendMessage(
    chatId,
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📢 <b>BROADCAST MESSAGE</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `সব অ্যাক্টিভ ইউজারকে পাঠানোর জন্য আপনার মেসেজটি লিখে পাঠান।\n` +
      `<i>বাতিল করতে চাইলে <code>/cancel</code> লিখুন।</i>`,
    { parse_mode: "HTML" },
  );
}

async function executeBroadcast(adminChatId, rawMessage) {
  const cleanMsg = String(rawMessage || "").trim();
  if (!cleanMsg) {
    await bot.sendMessage(adminChatId, `⚠️ খালি মেসেজ ব্রডকাস্ট করা যাবে না।`, {
      parse_mode: "HTML",
    });
    return;
  }

  const userIds = await getAllActiveUserIds();
  if (!userIds.length) {
    await bot.sendMessage(
      adminChatId,
      `📭 পাঠানোর মতো কোনো অ্যাক্টিভ ইউজার পাওয়া যায়নি।`,
      {
        parse_mode: "HTML",
      },
    );
    return;
  }

  const progressMsg = await bot.sendMessage(
    adminChatId,
    `⏳ <b>Broadcasting to ${userIds.length} users...</b>`,
    { parse_mode: "HTML" },
  );

  const formattedBroadcast =
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📢 <b>${escapeHtml(botName)} — Announcement</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `${escapeHtml(cleanMsg)}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━`;

  let sentCount = 0;
  let failedCount = 0;

  for (const uid of userIds) {
    try {
      await bot.sendMessage(uid, formattedBroadcast, {
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
      sentCount++;
    } catch (_err) {
      failedCount++;
    }
    await sleep(50);
  }

  await bot
    .editMessageText(
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `✅ <b>Broadcast Completed</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `👥 <b>Targeted Users:</b> <code>${userIds.length}</code>\n` +
        `🟢 <b>Delivered:</b> <code>${sentCount}</code>\n` +
        `🔴 <b>Failed / Blocked Bot:</b> <code>${failedCount}</code>\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━`,
      {
        chat_id: adminChatId,
        message_id: progressMsg.message_id,
        parse_mode: "HTML",
      },
    )
    .catch(() => {});
}

async function renderAdminDashboard(chatId, messageId = null) {
  const stats = await getStats();

  const text =
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🛡️ <b>ADMIN CONTROL DASHBOARD</b>\n` +
    `<i>${escapeHtml(botName)}</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `👥 <b>Total Users:</b> <code>${stats.totalUsers}</code>\n` +
    `🟢 <b>Active Users:</b> <code>${stats.activeUsers}</code>\n` +
    `🔴 <b>Blocked Users:</b> <code>${stats.blockedUsers}</code>\n` +
    `📧 <b>Generated Mails:</b> <code>${stats.totalEmails}</code>\n` +
    `🔐 <b>Total OTPs / Logs:</b> <code>${stats.totalOtps}</code>\n\n` +
    `<i>নিচের বাটন থেকে ইউজার ম্যানেজ, হিস্ট্রি ও ব্রডকাস্ট করুন:</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━`;

  const inlineKeyboard = {
    inline_keyboard: [
      [{ text: "👥 All Users & Block/Unblock", callback_data: "adm_users_1" }],
      [
        { text: "📢 Broadcast", callback_data: "adm_bcast" },
        { text: "⚡ Bulk Gen (5)", callback_data: "adm_bulk_5" },
      ],
      [{ text: "🔄 Refresh Stats", callback_data: "adm_dash" }],
    ],
  };

  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: "HTML",
      reply_markup: inlineKeyboard,
    });
  }

  return bot.sendMessage(chatId, text, {
    parse_mode: "HTML",
    reply_markup: inlineKeyboard,
  });
}

async function renderUsersList(chatId, page = 1, messageId = null) {
  const { users, total, totalPages } = await getUsersPaginated(page, 5);

  if (!users.length) {
    const emptyText = `📭 <b>কোনো ইউজার পাওয়া যায়নি।</b>`;
    if (messageId) {
      return bot.editMessageText(emptyText, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "⬅️ Back to Dashboard", callback_data: "adm_dash" }],
          ],
        },
      });
    }
    return bot.sendMessage(chatId, emptyText, { parse_mode: "HTML" });
  }

  const lines = users.map((u, idx) => {
    const num = (page - 1) * 5 + idx + 1;
    const statusIcon = u.is_blocked ? "🔴 Blocked" : "🟢 Active";
    const mailInfo = u.base_email
      ? `<code>${escapeHtml(u.base_email)}</code>`
      : `<i>Not Set</i>`;
    const roleBadge = u.role === "admin" ? "🛡️ Admin" : "👤 User";

    return (
      `<b>${num}. ${escapeHtml(u.full_name || "User")}</b> (${roleBadge})\n` +
      `   ├ ID: <code>${u.telegram_id}</code>\n` +
      `   ├ Mail: ${mailInfo}\n` +
      `   └ Status: <b>${statusIcon}</b>`
    );
  });

  const text =
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👥 <b>USERS LIST (Page ${page}/${totalPages})</b>\n` +
    `<i>Total Registered: ${total}</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `${lines.join("\n\n")}\n\n` +
    `<i>নিচে যেকোনো ইউজারের বাটনে চাপুন:</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━`;

  const buttons = users.map((u) => [
    {
      text: `${u.is_blocked ? "🔴" : "🟢"} ${u.full_name || u.telegram_id} (${u.telegram_id})`,
      callback_data: `adm_u_${u.telegram_id}_${page}`,
    },
  ]);

  const navRow = [];
  if (page > 1) {
    navRow.push({ text: "⬅️ Prev", callback_data: `adm_users_${page - 1}` });
  }
  if (page < totalPages) {
    navRow.push({ text: "Next ➡️", callback_data: `adm_users_${page + 1}` });
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }

  buttons.push([{ text: "🏠 Admin Dashboard", callback_data: "adm_dash" }]);

  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: buttons },
    });
  }

  return bot.sendMessage(chatId, text, {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: buttons },
  });
}

async function renderSingleUserControl(
  chatId,
  targetTelegramId,
  backPage = 1,
  messageId = null,
) {
  const targetUser = await getUserByTelegramId(targetTelegramId);
  if (!targetUser) {
    return bot.sendMessage(
      chatId,
      `❌ ইউজার <code>${escapeHtml(targetTelegramId)}</code> পাওয়া যায়নি।`,
      {
        parse_mode: "HTML",
      },
    );
  }

  const counts = await getUserCounts(targetUser.telegram_id);
  const statusText = targetUser.is_blocked ? "🔴 Blocked" : "🟢 Active";
  const mailText = targetUser.base_email
    ? `<code>${escapeHtml(targetUser.base_email)}</code>`
    : `<i>Set করা নেই</i>`;

  const text =
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 <b>USER CONTROL &amp; PROFILE</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `• <b>Name:</b> ${escapeHtml(targetUser.full_name || "User")}\n` +
    `• <b>Username:</b> ${targetUser.username ? `@${escapeHtml(targetUser.username)}` : "<i>N/A</i>"}\n` +
    `• <b>Telegram ID:</b> <code>${targetUser.telegram_id}</code>\n` +
    `• <b>Role:</b> <b>${escapeHtml(targetUser.role.toUpperCase())}</b>\n` +
    `• <b>Status:</b> <b>${statusText}</b>\n` +
    `• <b>Set Gmail:</b> ${mailText}\n` +
    `• <b>Generated Mails:</b> <code>${counts.mailCount}</code>\n` +
    `• <b>Received OTPs:</b> <code>${counts.otpCount}</code>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━`;

  const blockBtn = targetUser.is_blocked
    ? {
        text: "✅ Unblock User",
        callback_data: `adm_unblk_${targetUser.telegram_id}_${backPage}`,
      }
    : {
        text: "🚫 Block User",
        callback_data: `adm_blk_${targetUser.telegram_id}_${backPage}`,
      };

  const roleBtn =
    targetUser.role === "admin"
      ? {
          text: "👤 Make User",
          callback_data: `adm_dem_${targetUser.telegram_id}_${backPage}`,
        }
      : {
          text: "🛡️ Make Admin",
          callback_data: `adm_pro_${targetUser.telegram_id}_${backPage}`,
        };

  const keyboard = {
    inline_keyboard: [
      [blockBtn, roleBtn],
      [
        {
          text: "📜 Full User History (Mails + OTP)",
          callback_data: `adm_hist_${targetUser.telegram_id}_${backPage}`,
        },
      ],
      [{ text: "⬅️ Back to Users", callback_data: `adm_users_${backPage}` }],
    ],
  };

  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
  }

  return bot.sendMessage(chatId, text, {
    parse_mode: "HTML",
    reply_markup: keyboard,
  });
}

async function renderUserHistory(
  chatId,
  targetTelegramId,
  backPage = 1,
  messageId = null,
) {
  const targetUser = await getUserByTelegramId(targetTelegramId);
  if (!targetUser) {
    return bot.sendMessage(chatId, `❌ ইউজার পাওয়া যায়নি।`, {
      parse_mode: "HTML",
    });
  }

  const [recentMails, recentOtps] = await Promise.all([
    getUserRecentEmails(targetUser.telegram_id, 6),
    getUserRecentOtpLogs(targetUser.telegram_id, 6),
  ]);

  const mailLines = recentMails.length
    ? recentMails.map(
        (m, i) =>
          `<b>${i + 1}.</b> <code>${escapeHtml(m.generated_email)}</code> ` +
          `${m.last_otp ? `→ OTP: <code>${escapeHtml(m.last_otp)}</code>` : `<i>(Waiting)</i>`}`,
      )
    : [`<i>কোনো জেনারেটেড মেইল নেই।</i>`];

  const otpLines = recentOtps.length
    ? recentOtps.map(
        (o, i) =>
          `<b>${i + 1}.</b> Code: <code>${escapeHtml(o.otp_code)}</code> | To: <code>${escapeHtml(o.to_address || "N/A")}</code>\n` +
          `    <i>From: ${escapeHtml(o.from_address || "N/A")}</i>`,
      )
    : [`<i>কোনো OTP লগ পাওয়া যায়নি।</i>`];

  const text =
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📜 <b>USER HISTORY</b>\n` +
    `<i>${escapeHtml(targetUser.full_name || "User")} (<code>${targetUser.telegram_id}</code>)</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📧 <b>Recent Generated Mails:</b>\n${mailLines.join("\n")}\n\n` +
    `🔐 <b>Recent OTP / Forward Logs:</b>\n${otpLines.join("\n\n")}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━`;

  const keyboard = {
    inline_keyboard: [
      [
        {
          text: "⬅️ Back to User Control",
          callback_data: `adm_u_${targetUser.telegram_id}_${backPage}`,
        },
      ],
      [{ text: "🏠 Admin Dashboard", callback_data: "adm_dash" }],
    ],
  };

  if (messageId) {
    return bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: "HTML",
      reply_markup: keyboard,
    });
  }

  return bot.sendMessage(chatId, text, {
    parse_mode: "HTML",
    reply_markup: keyboard,
  });
}

async function handleGenerateSingle(chatId, user) {
  if (!user.base_email) {
    awaitingEmailInput.add(Number(user.telegram_id));
    await bot.sendMessage(
      chatId,
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `⚠️ <b>Gmail সেট করা নেই</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `আগে আপনার পার্সোনাল Gmail অ্যাড্রেসটি লিখে পাঠান:\n` +
        `<i>উদাহরণ:</i> <code>rahim.bd@gmail.com</code>`,
      { parse_mode: "HTML" },
    );
    return;
  }

  for (let attempt = 0; attempt < 15; attempt++) {
    const generated = generateCaseVariation(user.base_email);
    const normalized = normalizeEmail(generated);

    try {
      await createGeneratedEmailRecord(
        user.base_email,
        generated,
        normalized,
        user.telegram_id,
      );
      await bot.sendMessage(
        chatId,
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `✅ <b>Mail Generated Successfully</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `📧 <b>Generated Mail:</b>\n` +
          `<code>${escapeHtml(generated)}</code>\n\n` +
          `📥 <b>Base Mail:</b> <code>${escapeHtml(user.base_email)}</code>\n` +
          `🔄 <b>Forward To:</b> <code>${escapeHtml(forwardTargetMail)}</code>\n\n` +
          `<i>এই মেইলে OTP এলে সাথে সাথে এখানে চলে আসবে।</i>`,
        { parse_mode: "HTML" },
      );
      return;
    } catch (err) {
      if (err.code !== "23505") throw err;
    }
  }

  await bot.sendMessage(
    chatId,
    `⚠️ <b>নতুন ইউনিক ভ্যারিয়েশন তৈরি করা যায়নি।</b>\n<i>অনুগ্রহ করে আবার চেষ্টা করুন।</i>`,
    { parse_mode: "HTML" },
  );
}

async function handleMyMails(chatId, user) {
  const list = await getUserRecentEmails(user.telegram_id, 5);
  if (!list.length) {
    await bot.sendMessage(
      chatId,
      `📭 <b>কোনো মেইল পাওয়া যায়নি</b>\n<i>এখনো কোনো জেনারেটেড মেইল তৈরি করা হয়নি।</i>`,
      { parse_mode: "HTML" },
    );
    return;
  }

  const lines = list.map((item, idx) => {
    const statusBadge = item.last_otp
      ? `✅ OTP: <code>${escapeHtml(item.last_otp)}</code>`
      : `⏳ <i>Waiting OTP</i>`;
    return `<b>${idx + 1}.</b> <code>${escapeHtml(item.generated_email)}</code>\n    └ ${statusBadge}`;
  });

  await bot.sendMessage(
    chatId,
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📬 <b>Your Recent Mails</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${lines.join("\n\n")}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━`,
    { parse_mode: "HTML" },
  );
}

async function runBulkGenerate(chatId, user, count = 5) {
  const sourceMail = user.base_email || forwardTargetMail;
  const created = [];

  for (let i = 0; i < count; i++) {
    for (let attempt = 0; attempt < 15; attempt++) {
      const generated = generateCaseVariation(sourceMail);
      const normalized = normalizeEmail(generated);
      try {
        await createGeneratedEmailRecord(
          sourceMail,
          generated,
          normalized,
          user.telegram_id,
        );
        created.push(generated);
        break;
      } catch (err) {
        if (err.code !== "23505") throw err;
      }
    }
  }

  await bot.sendMessage(
    chatId,
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚡ <b>Bulk Generated (${created.length})</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${created.map((m, i) => `<b>${i + 1}.</b> <code>${escapeHtml(m)}</code>`).join("\n")}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━`,
    { parse_mode: "HTML" },
  );
}

async function handleRefreshOtp(chatId, uid) {
  const now = Date.now();
  const lastTime = refreshCooldown.get(uid) || 0;
  if (now - lastTime < 3000) {
    await bot.sendMessage(
      chatId,
      `⏳ <b>একটু অপেক্ষা করুন...</b> <i>মাত্রই ইনবক্স চেক করা হয়েছে।</i>`,
      { parse_mode: "HTML" },
    );
    return;
  }
  refreshCooldown.set(uid, now);

  const statusMsg = await bot.sendMessage(
    chatId,
    `🔄 <b>Gmail ইনবক্স চেক করা হচ্ছে...</b>`,
    { parse_mode: "HTML" },
  );

  try {
    await pollInboxForOtps(bot);
    await bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
    await bot.sendMessage(
      chatId,
      `✅ <b>ইনবক্স রিফ্রেশ সম্পন্ন হয়েছে।</b> <i>নতুন OTP বা Forwarding লিংক থাকলে সাথে সাথে পাঠানো হয়েছে।</i>`,
      { parse_mode: "HTML" },
    );
  } catch (err) {
    console.error("Manual refresh error:", err.message || err);
    await bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
    await bot.sendMessage(
      chatId,
      `⚠️ <b>ইনবক্স চেক করতে সমস্যা হয়েছে।</b> <i>আবার চেষ্টা করুন।</i>`,
      { parse_mode: "HTML" },
    );
  }
}

bot.on("callback_query", async (query) => {
  if (!query.from || !query.message || !query.data) return;

  try {
    const actor = await ensureUser(query.from);
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    const data = query.data;

    if (actor.role !== "admin") {
      await bot.answerCallbackQuery(query.id, {
        text: "⛔ শুধুমাত্র Admin এই Dashboard ব্যবহার করতে পারবে।",
        show_alert: true,
      });
      return;
    }

    if (data === "adm_dash") {
      await renderAdminDashboard(chatId, messageId);
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === "adm_bcast") {
      await bot.answerCallbackQuery(query.id);
      await promptBroadcastMessage(chatId, actor.telegram_id);
      return;
    }

    if (data.startsWith("adm_users_")) {
      const page = Number(data.replace("adm_users_", "")) || 1;
      await renderUsersList(chatId, page, messageId);
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith("adm_u_")) {
      const parts = data.split("_");
      const targetId = Number(parts[2]);
      const backPage = Number(parts[3]) || 1;
      await renderSingleUserControl(chatId, targetId, backPage, messageId);
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith("adm_blk_")) {
      const parts = data.split("_");
      const targetId = Number(parts[2]);
      const backPage = Number(parts[3]) || 1;
      await setUserBlocked(targetId, true);
      await renderSingleUserControl(chatId, targetId, backPage, messageId);
      await bot.answerCallbackQuery(query.id, { text: "🚫 User Blocked!" });
      return;
    }

    if (data.startsWith("adm_unblk_")) {
      const parts = data.split("_");
      const targetId = Number(parts[2]);
      const backPage = Number(parts[3]) || 1;
      await setUserBlocked(targetId, false);
      await renderSingleUserControl(chatId, targetId, backPage, messageId);
      await bot.answerCallbackQuery(query.id, { text: "✅ User Unblocked!" });
      return;
    }

    if (data.startsWith("adm_pro_")) {
      const parts = data.split("_");
      const targetId = Number(parts[2]);
      const backPage = Number(parts[3]) || 1;
      await setUserRole(targetId, "admin");
      await renderSingleUserControl(chatId, targetId, backPage, messageId);
      await bot.answerCallbackQuery(query.id, {
        text: "🛡️ Promoted to Admin!",
      });
      return;
    }

    if (data.startsWith("adm_dem_")) {
      const parts = data.split("_");
      const targetId = Number(parts[2]);
      const backPage = Number(parts[3]) || 1;
      await setUserRole(targetId, "user");
      await renderSingleUserControl(chatId, targetId, backPage, messageId);
      await bot.answerCallbackQuery(query.id, { text: "👤 Changed to User!" });
      return;
    }

    if (data.startsWith("adm_hist_")) {
      const parts = data.split("_");
      const targetId = Number(parts[2]);
      const backPage = Number(parts[3]) || 1;
      await renderUserHistory(chatId, targetId, backPage, messageId);
      await bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith("adm_bulk_")) {
      const count = Number(data.replace("adm_bulk_", "")) || 5;
      await bot.answerCallbackQuery(query.id, {
        text: `⚡ Generating ${count} mails...`,
      });
      await runBulkGenerate(chatId, actor, count);
      return;
    }

    await bot.answerCallbackQuery(query.id);
  } catch (err) {
    console.error("Callback query error:", err);
    await bot
      .answerCallbackQuery(query.id, { text: "❌ Error occurred" })
      .catch(() => {});
  }
});

bot.on("message", async (msg) => {
  if (!msg.from || !msg.text) return;

  try {
    const user = await ensureUser(msg.from);
    const chatId = msg.chat.id;
    const text = msg.text.trim();

    if (user.is_blocked) {
      await bot.sendMessage(
        chatId,
        `🚫 <b>Access Restricted</b>\n<i>আপনার অ্যাকাউন্টটি সাময়িকভাবে ব্লক করা হয়েছে।</i>`,
        { parse_mode: "HTML" },
      );
      return;
    }

    const isAdmin = user.role === "admin";

    if (text === "/cancel") {
      awaitingEmailInput.delete(Number(user.telegram_id));
      awaitingBroadcastInput.delete(Number(user.telegram_id));
      await bot.sendMessage(chatId, `👌 <b>অ্যাকশন বাতিল করা হয়েছে।</b>`, {
        parse_mode: "HTML",
      });
      return;
    }

    if (
      isAdmin &&
      awaitingBroadcastInput.has(Number(user.telegram_id)) &&
      !text.startsWith("/")
    ) {
      awaitingBroadcastInput.delete(Number(user.telegram_id));
      await executeBroadcast(chatId, text);
      return;
    }

    if (text === "/start") {
      const safeName = escapeHtml(user.full_name || "User");
      const statusBadge = user.base_email
        ? `🟢 <b>Active Mail:</b> <code>${escapeHtml(user.base_email)}</code>`
        : `🟡 <b>Status:</b> <i>Gmail সেট করা নেই — <b>✉️ Set My Gmail</b> চাপুন</i>`;

      const adminNote = isAdmin
        ? `\n\n🛡️ <b>Admin Access Active:</b> <code>/admin</code> অথবা নিচের <b>🛡️ Admin Dashboard</b> চাপুন।`
        : "";

      await bot.sendMessage(
        chatId,
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `💎 <b>${escapeHtml(botName)}</b>\n` +
          `<i>Smart Case-Variation &amp; Instant OTP</i>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `স্বাগতম, <b>${safeName}</b>!\n` +
          `${statusBadge}${adminNote}\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━`,
        {
          parse_mode: "HTML",
          ...mainKeyboard(isAdmin),
        },
      );
      return;
    }

    if (text === "🔄 Refresh OTP" || text === "/refresh") {
      await handleRefreshOtp(chatId, Number(user.telegram_id));
      return;
    }

    if (text === "✉️ Set My Gmail") {
      awaitingEmailInput.add(Number(user.telegram_id));
      await bot.sendMessage(
        chatId,
        `✉️ <b>আপনার পার্সোনাল Gmail লিখুন</b>\n\n` +
          `<i>যে Gmail থেকে ফরোয়ার্ড ও OTP নিতে চান সেটি পাঠান:</i>\n` +
          `<code>example@gmail.com</code>`,
        { parse_mode: "HTML" },
      );
      return;
    }

    if (text.startsWith("/setmail")) {
      const parts = text.split(/\s+/);
      const inputMail = (parts[1] || "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inputMail)) {
        await bot.sendMessage(
          chatId,
          `❌ <b>ভুল ইমেইল ফরম্যাট</b>\n<i>সঠিক নিয়ম:</i> <code>/setmail rahim@gmail.com</code>`,
          { parse_mode: "HTML" },
        );
        return;
      }

      const updated = await setUserBaseEmail(user.telegram_id, inputMail);
      awaitingEmailInput.delete(Number(user.telegram_id));
      await bot.sendMessage(
        chatId,
        `✅ <b>Gmail Saved!</b>\n\n` +
          `📧 <b>Your Mail:</b> <code>${escapeHtml(updated.base_email)}</code>\n` +
          `<i>এখন <b>✨ Generate Mail</b> চাপুন এবং <b>📖 Forwarding Guide</b> অনুযায়ী ফরোয়ার্ড সেট করুন।</i>`,
        { parse_mode: "HTML" },
      );
      return;
    }

    if (
      awaitingEmailInput.has(Number(user.telegram_id)) &&
      !text.startsWith("/")
    ) {
      const candidate = text.toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
        const updated = await setUserBaseEmail(user.telegram_id, candidate);
        awaitingEmailInput.delete(Number(user.telegram_id));
        await bot.sendMessage(
          chatId,
          `✅ <b>Gmail Saved!</b>\n\n` +
            `📧 <b>Your Mail:</b> <code>${escapeHtml(updated.base_email)}</code>\n` +
            `<i>এখন <b>✨ Generate Mail</b> চেপে ভ্যারিয়েশন তৈরি করতে পারেন।</i>`,
          { parse_mode: "HTML" },
        );
        return;
      }
    }

    if (
      text === "📖 Forwarding Guide" ||
      text === "📌 Forwarding Guide" ||
      text === "/guide"
    ) {
      await sendForwardingGuide(chatId);
      return;
    }

    if (
      text === "/gen" ||
      text === "✨ Generate Mail" ||
      text === "📧 Generate Mail"
    ) {
      await handleGenerateSingle(chatId, user);
      return;
    }

    if (
      text === "/mymails" ||
      text === "📬 My Mails" ||
      text === "📋 My Mails"
    ) {
      await handleMyMails(chatId, user);
      return;
    }

    if (
      text === "/admin" ||
      text === "/stats" ||
      text === "🛡️ Admin Dashboard" ||
      text === "📊 Admin Stats"
    ) {
      if (!isAdmin) {
        await bot.sendMessage(
          chatId,
          `⛔ <b>Permission Denied</b>\n<i>এই অপশনটি শুধুমাত্র Admin-এর জন্য।</i>`,
          { parse_mode: "HTML" },
        );
        return;
      }
      await renderAdminDashboard(chatId);
      return;
    }

    if (text === "/broadcast" || text.startsWith("/broadcast ")) {
      if (!isAdmin) {
        await bot.sendMessage(
          chatId,
          `⛔ <b>Permission Denied</b>\n<i>এই অপশনটি শুধুমাত্র Admin-এর জন্য।</i>`,
          { parse_mode: "HTML" },
        );
        return;
      }

      const inlinePayload = text.replace(/^\/broadcast\s*/i, "").trim();
      if (!inlinePayload) {
        await promptBroadcastMessage(chatId, user.telegram_id);
      } else {
        await executeBroadcast(chatId, inlinePayload);
      }
      return;
    }

    if (text.startsWith("/userhist ")) {
      if (!isAdmin) {
        await bot.sendMessage(
          chatId,
          `⛔ <b>Permission Denied</b>\n<i>এই অপশনটি শুধুমাত্র Admin-এর জন্য।</i>`,
          { parse_mode: "HTML" },
        );
        return;
      }
      const targetId = Number(text.split(/\s+/)[1]);
      if (!targetId) {
        await bot.sendMessage(
          chatId,
          `⚠️ ব্যবহার: <code>/userhist 123456789</code>`,
          {
            parse_mode: "HTML",
          },
        );
        return;
      }
      await renderUserHistory(chatId, targetId, 1);
      return;
    }

    if (text.startsWith("/bulk") || text === "⚡ Bulk Gen (5)") {
      if (!isAdmin) {
        await bot.sendMessage(
          chatId,
          `⛔ <b>Permission Denied</b>\n<i>এই অপশনটি শুধুমাত্র Admin-এর জন্য।</i>`,
          { parse_mode: "HTML" },
        );
        return;
      }
      const parts = text.split(/\s+/);
      const count =
        text === "⚡ Bulk Gen (5)"
          ? 5
          : Math.min(Math.max(parseInt(parts[1], 10) || 5, 1), 25);
      await runBulkGenerate(chatId, user, count);
      return;
    }

    if (
      text.startsWith("/promote ") ||
      text.startsWith("/demote ") ||
      text.startsWith("/block ") ||
      text.startsWith("/unblock ")
    ) {
      if (!isAdmin) {
        await bot.sendMessage(
          chatId,
          `⛔ <b>Permission Denied</b>\n<i>এই অপশনটি শুধুমাত্র Admin-এর জন্য।</i>`,
          { parse_mode: "HTML" },
        );
        return;
      }

      const [cmd, targetIdRaw] = text.split(/\s+/);
      const targetId = Number(targetIdRaw);
      if (!targetId) {
        await bot.sendMessage(
          chatId,
          `⚠️ <b>ব্যবহার:</b> <code>/promote 123456789</code>`,
          { parse_mode: "HTML" },
        );
        return;
      }

      if (cmd === "/promote") {
        await setUserRole(targetId, "admin");
        await bot.sendMessage(
          chatId,
          `🛡️ User <code>${targetId}</code> এখন <b>Admin</b>।`,
          { parse_mode: "HTML" },
        );
      } else if (cmd === "/demote") {
        await setUserRole(targetId, "user");
        await bot.sendMessage(
          chatId,
          `👤 User <code>${targetId}</code> এখন <b>User</b>।`,
          { parse_mode: "HTML" },
        );
      } else if (cmd === "/block") {
        await setUserBlocked(targetId, true);
        await bot.sendMessage(
          chatId,
          `🚫 User <code>${targetId}</code> ব্লক করা হয়েছে।`,
          { parse_mode: "HTML" },
        );
      } else if (cmd === "/unblock") {
        await setUserBlocked(targetId, false);
        await bot.sendMessage(
          chatId,
          `✅ User <code>${targetId}</code> আনব্লক করা হয়েছে।`,
          { parse_mode: "HTML" },
        );
      }
      return;
    }
  } catch (err) {
    console.error("Bot message error:", err);
    await bot
      .sendMessage(
        msg.chat.id,
        `❌ <b>একটি সমস্যা হয়েছে</b>\n<i>অনুগ্রহ করে আবার চেষ্টা করুন।</i>`,
        { parse_mode: "HTML" },
      )
      .catch(() => {});
  }
});

const pollInterval = Number(process.env.POLL_INTERVAL_MS) || 3500;
let isPolling = false;

setInterval(async () => {
  if (isPolling) return;
  isPolling = true;
  try {
    await pollInboxForOtps(bot);
  } catch (err) {
    console.error("Gmail polling error:", err.message || err);
  } finally {
    isPolling = false;
  }
}, pollInterval);

console.log(`${botName} (Full In-Bot Admin + Broadcast) is running...`);
