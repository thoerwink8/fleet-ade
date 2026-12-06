const PLACEHOLDER = "<路径>";

const END = String.raw`\s"'\`<>,;，。；：、）)\]}`;
// Only the places a person's own files live: a drive, a share, the home folder, or a system's
// usual user and data roots. A project-relative or unusual absolute path is the user's to read.
const POSIX_ROOTS =
  "(?:Users|home|root|var|tmp|opt|mnt|private|etc|srv|Volumes|workspace|workspaces|app|data)";
const QUOTED_PATH = new RegExp(
  String.raw`(["'\`])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|/${POSIX_ROOTS}/)[^"'\`\r\n]*\1`,
  "g",
);
// A space belongs to an unquoted path only inside a folder name: up to three words, then a separator.
const WORD = String.raw`[^\s\\/"'\`<>|*?,;]`;
const BODY = String.raw`(?:[^${END}|*?]| (?=(?:${WORD}+ ){0,2}${WORD}+[\\/]))*`;
const WINDOWS_PATH = new RegExp(String.raw`(?<![\w])[A-Za-z]:[\\/]${BODY}`, "g");
const UNC_PATH = new RegExp(String.raw`\\\\[^\s\\"'\`]+\\${BODY}`, "g");
const HOME_PATH = new RegExp(String.raw`(?<![\w./-])~[\\/]${BODY}`, "g");
const POSIX_PATH = new RegExp(String.raw`(?<![\w./:-])/${POSIX_ROOTS}/${BODY}`, "g");

/**
 * Replaces absolute paths on the user's computer with a placeholder, so error text can be shown
 * or copied without exposing project or home directory names. Relative paths and URLs are kept.
 */
export function scrubLocalPaths(text: string): string {
  return text
    .replace(QUOTED_PATH, (_match, quote: string) => `${quote}${PLACEHOLDER}${quote}`)
    .replace(UNC_PATH, PLACEHOLDER)
    .replace(WINDOWS_PATH, PLACEHOLDER)
    .replace(HOME_PATH, PLACEHOLDER)
    .replace(POSIX_PATH, PLACEHOLDER);
}
