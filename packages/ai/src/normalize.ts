// Canonical text for every check: lookalike letters and invisible characters must not get past a pattern.
const LOOKALIKES: Record<string, string> = {
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", У: "Y", І: "I", Ј: "J", Ѕ: "S",
  а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", һ: "h", ӏ: "l",
  Α: "A", Β: "B", Ε: "E", Ζ: "Z", Η: "H", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T", Υ: "Y", Χ: "X",
  ο: "o", ν: "v", ρ: "p", τ: "t", υ: "u", ι: "i", κ: "k",
  ı: "i", ȷ: "j", ɩ: "i", ɑ: "a", ɡ: "g", ʋ: "v",
};

// small capitals (ᴏᴛᴘ) to plain letters
const SMALL_CAPS: Record<string, string> = Object.fromEntries([..."ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ"].map((c, i) => [c, "abcdefghijklmnopqrstuvwxyz"[i]!]));

// NFKC, then invisible characters removed, marks stripped from Latin letters (O̶T̶P̶, Ǫ), and Cyrillic, Greek
// and small-capital lookalikes mapped to Latin. Indic letters keep their marks: they are part of the letter.
export function normalize(s: string): string {
  return s.normalize("NFKC").replace(/\p{Cf}/gu, "")
    .normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").replace(/\u093c/g, "").normalize("NFC") // nukta: फ़ reads as फ
    .replace(/[\u0131\u0237\u0250-\u02af\u0370-\u03ff\u0400-\u052f\u1d00-\u1d2b\ua730-\ua7ff]/g, (c) => LOOKALIKES[c] ?? SMALL_CAPS[c] ?? c)
    .replace(/_/g, " "); // "o_t_p" reads as "o t p" for every check
}
