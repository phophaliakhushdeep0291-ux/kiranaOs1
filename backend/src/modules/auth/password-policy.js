import { AppError } from "../../middleware/error.js";

/**
 * Rules for NEW passwords only. Sign-in never applies them, so a password chosen
 * before they existed keeps working until its owner changes it.
 *
 * The till shows this same number before sending the form
 * (frontend/src/features/core/auth/api.ts); a frontend test holds the
 * two together.
 */
export const MIN_NEW_PASSWORD_LENGTH = 12;

// What people actually reach for: the worldwide favourites, and the names, places
// and blessings that fill the Indian lists. Matched anywhere in the password and
// through the usual swaps (P@ssw0rd), so short entries cover their longer forms.
const COMMON_WORDS = `
  password passcode passwd pass admin administrator root welcome login signin letmein access secret default
  changeme changeit change test testing guest user demo hello master super computer internet google gmail
  yahoo facebook instagram whatsapp youtube samsung android iphone apple nokia windows
  iloveyou loveyou love lovely baby angel princess sunshine monkey dragon shadow tiger lion flower butterfly
  football cricket baseball superman batman pokemon freedom jesus christ michael jordan charlie
  owner manager cashier staff shop store business billing counter kirana artha dukaan dukan bazaar bazar
  india indian bharat hindustan mumbai bombay delhi pune jaipur jodhpur kolkata chennai hyderabad bangalore
  bengaluru ahmedabad surat lucknow indore nagpur patna bhopal dubai
  krishna krishan ganesh ganesha hanuman bajrang shiva shiv shankar mahadev harhar namah shivay bhole
  sairam sai jaishreeram jaishriram shriram shreeram sriram ram sita jaimatadi matadi radhe radha laxmi lakshmi
  durga saraswati bismillah allah mohammed muhammad waheguru
  rahul rohit amit sachin dhoni virat kohli salman khan priya pooja neha deepak sanjay vijay rajesh suresh ramesh
  पासवर्ड भारत इंडिया दुकान जयश्रीराम श्रीराम राम राधे कृष्ण गणेश महादेव जयमातादी लक्ष्मी
`.trim().split(/\s+/);

const SEQUENCES = [
  "01234567890", "०१२३४५६७८९०", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm",
  "1qaz2wsx3edc4rfv5tgb6yhn7ujm", "1q2w3e4r5t6y7u8i9o0p",
].flatMap((run) => [run, [...run].reverse().join("")]);

const SWAPS = { a: "[a@4]", e: "[e3]", i: "[i1!]", l: "[l1]", o: "[o0]", s: "[s$5]", t: "[t7]" };
// Fewer characters than this left over, once the guessable parts are gone, is a guess.
const MIN_OWN_CHARACTERS = 5;
const MIN_DIFFERENT_CHARACTERS = 5;

const tidy = (value) => String(value ?? "").normalize("NFKC").toLowerCase();
const wordPattern = (words) => new RegExp(
  [...new Set(words)]
    .sort((a, b) => b.length - a.length)
    .map((word) => [...word].map((letter) => SWAPS[letter] ?? letter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(""))
    .join("|"),
  "gu",
);

/** The shopkeeper's own details: on the bill, on the shopfront, known to every customer. */
function ownWords(details) {
  return details.flatMap((detail) => {
    const text = tidy(detail);
    const digits = text.replace(/\D/g, "");
    // Nine digits are the number itself, with or without a country code or a leading 0.
    if (digits.length >= 9) return [digits.slice(-9)];
    return text.split("@")[0].split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => word.length >= 3);
  });
}

/** Drop runs such as 1234, qwerty and aaaa. */
function withoutRuns(text) {
  const letters = [...text];
  let kept = "";
  for (let at = 0; at < letters.length;) {
    let end = at + 1;
    while (end < letters.length && letters[end] === letters[at]) end += 1;
    if (end - at < 3) {
      end = at + 1;
      while (end < letters.length && SEQUENCES.some((run) => run.includes(letters.slice(at, end + 1).join("")))) end += 1;
    }
    if (end - at < 3) {
      kept += letters[at];
      at += 1;
    } else {
      at = end;
    }
  }
  return kept;
}

export function isEasilyGuessed(password, details = []) {
  const text = tidy(password).replace(/\s+/g, "");
  if (new Set(text).size < MIN_DIFFERENT_CHARACTERS) return true;
  const rest = text.replace(wordPattern([...COMMON_WORDS, ...ownWords(details)]), " ").replace(/[^\p{L}\p{M}\p{N} ]/gu, "");
  return [...rest.split(" ").map(withoutRuns).join("")].length < MIN_OWN_CHARACTERS;
}

/** `details`: the names, mobile numbers and emails of the person and the shop. */
export function assertNewPasswordAllowed(password, details = []) {
  if (!isEasilyGuessed(password, details)) return;
  throw new AppError(
    "Too easy to guess. Do not use common words, your phone number or your shop's name. Three or four unrelated words work well.",
    400,
    "PASSWORD_TOO_COMMON",
  );
}
