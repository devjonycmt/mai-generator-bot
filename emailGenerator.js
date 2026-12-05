function generateCaseVariation(baseEmail) {
  const parts = String(baseEmail || "")
    .trim()
    .split("@");
  if (parts.length !== 2) {
    throw new Error("Invalid base email format");
  }

  const [localPart, domain] = parts;
  let variedLocal = "";

  for (let i = 0; i < localPart.length; i++) {
    const ch = localPart[i];
    if (/[a-zA-Z]/.test(ch)) {
      variedLocal += Math.random() < 0.5 ? ch.toLowerCase() : ch.toUpperCase();
    } else {
      variedLocal += ch;
    }
  }

  return `${variedLocal}@${domain.toLowerCase()}`;
}

function normalizeEmail(email) {
  return String(email || "")
    .trim()
    .toLowerCase();
}

module.exports = {
  generateCaseVariation,
  normalizeEmail,
};
