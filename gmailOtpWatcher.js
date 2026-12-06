require("dotenv").config();
const { google } = require("googleapis");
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

function createGmailClient() {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI,
  );

  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
  });

  return google.gmail({ version: "v1", auth: oauth2Client });
}

function decodeBase64Url(str = "") {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

function extractRawAndCleanText(payload) {
  let rawCombined = "";

  function walk(part) {
    if (!part) return;
    if (part.body && part.body.data) {
      rawCombined += decodeBase64Url(part.body.data) + "\n";
    }
    if (Array.isArray(part.parts)) {
      for (const sub of part.parts) {
        walk(sub);
      }
    }
  }

  walk(payload);

  const decodedEntities = rawCombined
    .replace(/&amp;/gi, "&")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"');

  const cleanText = decodedEntities
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  return { rawCombined: decodedEntities, cleanText };
}

function extractForwardingLink(rawText = "", cleanText = "") {
  const fullText = `${rawText}\n${cleanText}`;

  const urlMatches = fullText.match(/https?:\/\/[^\s"'<>()]+/gi) || [];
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

function extractForwardingCode(text = "") {
  const withoutUrls = text.replace(/https?:\/\/[^\s"'<>()]+/gi, " ");
  const codeMatch = withoutUrls.match(
    /(?:confirmation\s*code|code|verify)\s*(?:is|:|-)?\s*\b([0-9]{4,10})\b/i,
  );
  return codeMatch ? codeMatch[1] : null;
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

// শুধুমাত্র Telegram এবং WhatsApp থেকে আসা মেইলকে অনুমোদন দেওয়া
function isAllowedOtpSource(fromHeader = "", subject = "", bodyText = "") {
  const fromLower = String(fromHeader || "").toLowerCase();
  const subjectLower = String(subject || "").toLowerCase();
  const bodySnippet = String(bodyText || "")
    .slice(0, 600)
    .toLowerCase();

  const isTelegram =
    fromLower.includes("telegram.org") ||
    fromLower.includes("telegram") ||
    subjectLower.includes("telegram") ||
    bodySnippet.includes("telegram.org") ||
    bodySnippet.includes("t.me");

  const isWhatsApp =
    fromLower.includes("whatsapp.com") ||
    fromLower.includes("whatsapp.net") ||
    fromLower.includes("whatsapp") ||
    subjectLower.includes("whatsapp") ||
    bodySnippet.includes("whatsapp.com");

  return isTelegram || isWhatsApp;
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

function extractAllEmails(text = "") {
  const matches = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  const rawSet = matches.map((m) => m.trim().toLowerCase());
  const normSet = matches.map((m) => normalizeEmail(m));
  return [...new Set([...rawSet, ...normSet])];
}

// ইউজারের সেট করা Gmail অনুযায়ী সঠিক ইউজার খুঁজে বের করা
async function resolveForwardingUser(candidateEmails, fullText = "") {
  const baseReceivingMail = normalizeEmail(process.env.BASE_GMAIL || "");
  const lowerText = String(fullText || "").toLowerCase();

  const { data: users, error } = await supabase
    .from("bot_users")
    .select("telegram_id, base_email, is_blocked");

  if (error) {
    console.error("[FWD] bot_users query error:", error.message);
    return { telegramId: null, userMail: null };
  }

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

  if (
    baseReceivingMail &&
    candidateEmails.includes(baseReceivingMail) &&
    fallbackAdminId
  ) {
    return {
      emailRecord: null,
      telegramId: Number(fallbackAdminId),
      matchedAddress: process.env.BASE_GMAIL,
    };
  }

  return {
    emailRecord: null,
    telegramId: null,
    matchedAddress:
      candidateEmails[0] || normalizeEmail(process.env.BASE_GMAIL),
  };
}

function detectServiceBadge(fromHeader = "", subject = "") {
  const combined = `${fromHeader} ${subject}`.toLowerCase();
  if (combined.includes("telegram")) return "✈️ Telegram";
  if (combined.includes("whatsapp")) return "💬 WhatsApp";
  return "🔐 Verification";
}

function formatSpacedCode(code = "") {
  const clean = String(code || "").trim();
  if (clean.length >= 4 && clean.length <= 8) {
    return clean.split("").join(" ");
  }
  return clean;
}

async function pollInboxForOtps(bot) {
  if (
    !process.env.GOOGLE_REFRESH_TOKEN ||
    process.env.GOOGLE_REFRESH_TOKEN === "YOUR_GOOGLE_REFRESH_TOKEN"
  ) {
    return;
  }

  const gmail = createGmailClient();

  const listRes = await gmail.users.messages.list({
    userId: "me",
    maxResults: 10,
    labelIds: ["INBOX"],
    q: "newer_than:1d",
  });

  const messages = listRes.data.messages || [];
  if (messages.length === 0) return;

  const admins = await getAdminList();
  const adminIds = admins.map((a) => Number(a.telegram_id)).filter(Boolean);
  const primaryAdminId = adminIds.length > 0 ? adminIds[0] : null;
  const botTitle = escapeHtml(process.env.BOT_NAME || "NEXA Mail OTP Bot");

  for (const item of messages) {
    const msgId = item.id;
    const alreadyDone = await isMessageProcessed(msgId);
    if (alreadyDone) continue;

    const msgRes = await gmail.users.messages.get({
      userId: "me",
      id: msgId,
      format: "full",
    });

    const payload = msgRes.data.payload || {};
    const headers = payload.headers || [];

    const getHeader = (name) =>
      (headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {})
        .value || "";

    const toHeader = getHeader("To");
    const deliveredToHeader = getHeader("Delivered-To");
    const xForwardedForHeader = getHeader("X-Forwarded-For");
    const replyToHeader = getHeader("Reply-To");
    const fromHeader = getHeader("From");
    const subject = getHeader("Subject");

    const { rawCombined, cleanText } = extractRawAndCleanText(payload);

    const allText = `${toHeader} ${deliveredToHeader} ${xForwardedForHeader} ${replyToHeader} ${fromHeader} ${subject} ${cleanText} ${rawCombined}`;
    const candidateEmails = extractAllEmails(allText);

    // ১. Gmail Forwarding Confirmation মেইল হলে ইউজার ও Admin উভয় বটে লিংক পাঠানো
    if (isForwardingConfirmationMail(subject, cleanText)) {
      const confirmLink = extractForwardingLink(rawCombined, cleanText);
      const confirmCode = extractForwardingCode(`${subject}\n${cleanText}`);

      const { telegramId: targetUserId, userMail: targetMail } =
        await resolveForwardingUser(candidateEmails, allText);

      console.log("[FWD]", {
        msgId,
        targetUserId,
        targetMail,
        adminIds,
        hasLink: Boolean(confirmLink),
      });

      await recordOtpAndUpdateEmail({
        gmailMessageId: msgId,
        emailRecord: null,
        toAddress: targetMail || toHeader,
        fromAddress: fromHeader,
        subject,
        otpCode: confirmCode || "FWD_LINK",
        deliveredTo: targetUserId || primaryAdminId,
      });

      if (confirmLink) {
        const displayMail =
          targetMail || toHeader || process.env.BASE_GMAIL || "Gmail";
        const fwdMsg =
          `✅ <b>${botTitle}</b>\n` +
          `<i>Forwarding Link Ready</i>\n` +
          `────────────────────\n\n` +
          `📧 <b>Mail:</b> <code>${escapeHtml(displayMail)}</code>\n` +
          (confirmCode
            ? `🔢 <b>Code:</b> <code><b>${escapeHtml(confirmCode)}</b></code>\n`
            : "") +
          `\n🔗 <b>Confirmation Link</b> <i>(ট্যাপ করে কপি করুন)</i>:\n` +
          `<code>${escapeHtml(confirmLink)}</code>\n\n` +
          `────────────────────\n` +
          `<i>লিংকটি ব্রাউজারে ওপেন করে Forwarding কনফার্ম করুন।</i>`;

        const recipients = [
          ...new Set([...(targetUserId ? [targetUserId] : []), ...adminIds]),
        ];
        for (const uid of recipients) {
          try {
            await bot.sendMessage(uid, fwdMsg, {
              parse_mode: "HTML",
              disable_web_page_preview: true,
            });
            console.log("[FWD] Sent to:", uid);
          } catch (err) {
            console.error("[FWD] Failed to send to:", uid, err.message || err);
          }
        }
      }

      continue;
    }

    // ২. শুধুমাত্র Telegram ও WhatsApp থেকে আসা মেইল চেক করা; অন্য কোনো সোর্স হলে স্কিপ করা
    if (!isAllowedOtpSource(fromHeader, subject, cleanText)) {
      continue;
    }

    const otpCode = extractOtpCode(subject, cleanText);
    if (!otpCode) continue;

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
      const spacedOtp = escapeHtml(formatSpacedCode(otpCode));

      const otpMessage =
        `✅ <b>OTP Received Successfully</b>\n` +
        `<i>${botTitle}</i>\n` +
        `────────────────────\n\n` +
        `🔑 <b>YOUR OTP CODE</b>\n` +
        `<code><b>${safeOtp}</b></code>\n` +
        `<pre><b>${spacedOtp}</b></pre>\n\n` +
        `📧 <b>Mail:</b> <code>${escapeHtml(matchedAddress)}</code>\n` +
        `🏷️ <b>Source:</b> <b>${serviceTag}</b>\n` +
        `📨 <b>From:</b> <i>${escapeHtml(fromHeader)}</i>\n\n` +
        `────────────────────\n` +
        `<i>কপি করতে উপরের কোডে ট্যাপ করুন।</i>`;

      await bot
        .sendMessage(telegramId, otpMessage, { parse_mode: "HTML" })
        .catch(() => {});
    }
  }
}

module.exports = {
  pollInboxForOtps,
};
