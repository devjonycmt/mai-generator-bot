require("dotenv").config();
const http = require("http");
const { normalizeEmail } = require("./emailGenerator");
const {
  supabase,
  isMessageProcessed,
  findEmailByNormalized,
  findUserByBaseEmail,
  recordOtpAndUpdateEmail,
  getAdminList,
} = require("./supabaseClient");

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function extractAllEmails(text = "") {
  const matches = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  const rawSet = matches.map((m) => m.trim().toLowerCase());
  const normSet = matches.map((m) => normalizeEmail(m));
  return [...new Set([...rawSet, ...normSet])];
}

function isForwardingConfirmationMail(subject = "", body = "") {
  const text = `${subject} ${body}`.toLowerCase();
  return (
    text.includes("forwarding") &&
    (text.includes("confirmation") ||
      text.includes("confirm") ||
      text.includes("verify"))
  );
}

function extractForwardingLink(text = "") {
  const urlMatches = text.match(/https?:\/\/[^\s"'<>()]+/gi) || [];
  for (const rawUrl of urlMatches) {
    const cleanedUrl = rawUrl.replace(/[.,;]+$/, "");
    if (
      cleanedUrl.includes("mail-settings.google.com") ||
      cleanedUrl.includes("forwarding") ||
      cleanedUrl.includes("confirm") ||
      cleanedUrl.includes("fv=")
    ) {
      return cleanedUrl;
    }
  }
  return urlMatches.length > 0 ? urlMatches[0].replace(/[.,;]+$/, "") : null;
}

function extractOtpCode(subject = "", body = "") {
  const cleanSubject = subject.replace(/https?:\/\/[^\s"'<>()]+/gi, " ");
  const cleanBody = body.replace(/https?:\/\/[^\s"'<>()]+/gi, " ");
  const combined = `${cleanSubject}\n${cleanBody}`;

  const labeledMatch = combined.match(
    /(?:code|otp|pin|verification)\s*(?:is|:|-)?\s*([A-Z0-9]{4,8})\b/i,
  );
  if (
    labeledMatch &&
    labeledMatch[1] &&
    labeledMatch[1].toLowerCase() !== "https"
  ) {
    return labeledMatch[1];
  }

  const subjectCodeMatch = cleanSubject.match(/\b(\d{4,8})\b/);
  if (subjectCodeMatch && subjectCodeMatch[1]) {
    return subjectCodeMatch[1];
  }

  const genericMatch = cleanBody.match(/\b(\d{4,8})\b/);
  return genericMatch ? genericMatch[1] : null;
}

function detectServiceBadge(fromHeader = "", subject = "") {
  const combined = `${fromHeader} ${subject}`.toLowerCase();
  if (combined.includes("telegram")) return "✈️ Telegram";
  if (combined.includes("whatsapp")) return "💬 WhatsApp";
  return "🔐 Verification";
}

async function resolveOwnerTelegramId(candidateEmails, fallbackAdminId) {
  for (const addr of candidateEmails) {
    const found = await findEmailByNormalized(addr);
    if (found && found.assigned_to) {
      return {
        emailRecord: found,
        telegramId: Number(found.assigned_to),
        matchedAddress: found.generated_email,
      };
    }
  }

  const baseReceivingMail = normalizeEmail(process.env.BASE_GMAIL || "");
  for (const addr of candidateEmails) {
    if (!addr || normalizeEmail(addr) === baseReceivingMail) continue;
    const ownerUser = await findUserByBaseEmail(addr);
    if (ownerUser && !ownerUser.is_blocked) {
      return {
        emailRecord: null,
        telegramId: Number(ownerUser.telegram_id),
        matchedAddress: addr,
      };
    }
  }

  if (fallbackAdminId) {
    return {
      emailRecord: null,
      telegramId: Number(fallbackAdminId),
      matchedAddress: candidateEmails[0] || process.env.BASE_GMAIL || "Gmail",
    };
  }

  return {
    emailRecord: null,
    telegramId: null,
    matchedAddress: candidateEmails[0] || "Gmail",
  };
}

async function resolveForwardingUser(candidateEmails, fullText = "") {
  const baseReceivingMail = normalizeEmail(process.env.BASE_GMAIL || "");
  const lowerText = String(fullText || "").toLowerCase();

  const { data: users } = await supabase
    .from("bot_users")
    .select("telegram_id, base_email, is_blocked");

  for (const u of users || []) {
    if (!u.base_email || u.is_blocked) continue;
    const exactMail = String(u.base_email).trim().toLowerCase();
    const normMail = normalizeEmail(u.base_email);
    if (normMail === baseReceivingMail) continue;

    if (
      candidateEmails.includes(exactMail) ||
      candidateEmails.includes(normMail) ||
      lowerText.includes(exactMail) ||
      lowerText.includes(normMail)
    ) {
      return {
        telegramId: Number(u.telegram_id),
        userMail: u.base_email,
      };
    }
  }

  return { telegramId: null, userMail: null };
}

async function processIncomingMailWebhook(bot, payload) {
  // Google Cloud Pub/Sub Push format হলে decode করা
  if (payload && payload.message && payload.message.data) {
    const decodedStr = Buffer.from(payload.message.data, "base64").toString(
      "utf8",
    );
    const pubsubData = JSON.parse(decodedStr || "{}");
    return {
      ok: true,
      type: "pubsub_push_ack",
      historyId: pubsubData.historyId || null,
    };
  }

  const msgId = String(payload.messageId || `gas_${Date.now()}`);
  const alreadyDone = await isMessageProcessed(msgId);
  if (alreadyDone) return { ok: true, skipped: "already_processed" };

  const toHeader = payload.to || "";
  const deliveredTo = payload.deliveredTo || "";
  const fromHeader = payload.from || "";
  const subject = payload.subject || "";
  const bodyText = payload.body || "";

  const allText = `${toHeader} ${deliveredTo} ${fromHeader} ${subject} ${bodyText}`;
  const candidateEmails = extractAllEmails(allText);

  const admins = await getAdminList();
  const adminIds = admins.map((a) => Number(a.telegram_id)).filter(Boolean);
  const primaryAdminId = adminIds.length > 0 ? adminIds[0] : null;
  const botTitle = escapeHtml(process.env.BOT_NAME || "NEXA Mail OTP Bot");

  if (isForwardingConfirmationMail(subject, bodyText)) {
    const confirmLink = extractForwardingLink(`${subject}\n${bodyText}`);
    const { telegramId: targetUserId, userMail: targetMail } =
      await resolveForwardingUser(candidateEmails, allText);

    await recordOtpAndUpdateEmail({
      gmailMessageId: msgId,
      emailRecord: null,
      toAddress: targetMail || toHeader,
      fromAddress: fromHeader,
      subject,
      otpCode: "FWD_LINK",
      deliveredTo: targetUserId || primaryAdminId,
    });

    if (confirmLink) {
      const displayMail =
        targetMail || toHeader || process.env.BASE_GMAIL || "Gmail";
      const fwdMsg =
        `✅ <b>${botTitle}</b>\n` +
        `<i>Forwarding Link Ready</i>\n` +
        `────────────────────\n\n` +
        `📧 <b>Mail:</b> <code>${escapeHtml(displayMail)}</code>\n\n` +
        `🔗 <b>Confirmation Link</b>:\n` +
        `<code>${escapeHtml(confirmLink)}</code>\n\n` +
        `────────────────────\n` +
        `<i>লিংকটি ব্রাউজারে ওপেন করে Forwarding কনফার্ম করুন।</i>`;

      const recipients = [
        ...new Set([...(targetUserId ? [targetUserId] : []), ...adminIds]),
      ];
      for (const uid of recipients) {
        await bot
          .sendMessage(uid, fwdMsg, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
          })
          .catch(() => {});
      }
    }

    return { ok: true, type: "forwarding_link" };
  }

  const otpCode = payload.otpCode || extractOtpCode(subject, bodyText);
  if (!otpCode) {
    return { ok: true, skipped: "no_otp_found" };
  }

  const { emailRecord, telegramId, matchedAddress } =
    await resolveOwnerTelegramId(candidateEmails, primaryAdminId);

  await recordOtpAndUpdateEmail({
    gmailMessageId: msgId,
    emailRecord,
    toAddress: matchedAddress,
    fromAddress: fromHeader,
    subject,
    otpCode,
    deliveredTo: telegramId,
  });

  if (telegramId) {
    const serviceTag = escapeHtml(detectServiceBadge(fromHeader, subject));
    const safeOtp = escapeHtml(otpCode);
    const recordKey =
      emailRecord && emailRecord.id ? String(emailRecord.id) : "0";

    const otpMessage =
      `✅ <b>OTP Received Successfully</b>\n` +
      `<i>${botTitle}</i>\n` +
      `────────────────────\n\n` +
      `🔑 <b>YOUR OTP CODE</b>\n` +
      `<blockquote><b>${safeOtp}</b></blockquote>\n\n` +
      `📧 <b>Mail:</b> <code>${escapeHtml(matchedAddress)}</code>\n` +
      `🏷️ <b>Source:</b> <b>${serviceTag}</b>\n` +
      `📨 <b>From:</b> <i>${escapeHtml(fromHeader)}</i>\n\n` +
      `────────────────────`;

    const otpButtons = {
      inline_keyboard: [
        [
          { text: "📋 Copy OTP", callback_data: `otp_copy_${safeOtp}` },
          { text: "✨ New Mail", callback_data: `otp_new_${recordKey}` },
        ],
      ],
    };

    await bot
      .sendMessage(telegramId, otpMessage, {
        parse_mode: "HTML",
        reply_markup: otpButtons,
      })
      .catch(() => {});
  }

  return { ok: true, type: "otp_delivered", telegramId, otpCode };
}

function startOtpWebhookServer(bot) {
  const port = Number(process.env.PORT) || 8080;
  const secret = process.env.WEBHOOK_SECRET || "nexa_otp_secret_2026";

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ status: "running", service: "NEXA OTP Webhook" }),
      );
      return;
    }

    if (req.method === "POST" && req.url.startsWith("/webhook/otp")) {
      let rawBody = "";
      req.on("data", (chunk) => {
        rawBody += chunk;
      });

      req.on("end", async () => {
        try {
          const parsed = JSON.parse(rawBody || "{}");
          const isPubSub = Boolean(
            parsed && parsed.message && parsed.message.data,
          );
          const incomingSecret = req.headers["x-webhook-secret"];

          if (!isPubSub && secret && incomingSecret !== secret) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
            return;
          }

          const result = await processIncomingMailWebhook(bot, parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          console.error("[Webhook OTP Error]:", err.message || err);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not Found" }));
  });

  server.listen(port, () => {
    console.log(`🚀 OTP Webhook Server listening on port ${port}`);
  });
}

module.exports = { startOtpWebhookServer };
