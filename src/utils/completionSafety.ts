// A suggestion is sent as literal terminal input. Reject control keys (including
// Enter and paste escapes), invisible direction overrides and common credentials.
const unsafeText = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const secrets = [
  /(?:pass(?:word|wd|phrase)?|token|secret|(?:api|private|access|secret)[-_]?key(?:[-_]?id)?|auth(?:orization)?|cookie|credential|pwd|密码|密钥)["']?\s*[:=]\s*\S/i,
  /(?:^|\s)(?:--?[\w-]*(?:password|passwd|passphrase|pass|token|secret|api[-_]?key|access[-_]?key|auth|cookie|credential|pwd)|--(?:proxy-)?user)(?:\s+|=)\S/i,
  /\b(?:bearer|basic)\s+[\w+/.-]+=*/i,
  /\bhttps?:\/\/[^\s/@]+@/i,
  /\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]*:[^\s/@]*@/i,
  /\b(?:sshpass|mysql(?:dump)?|mariadb|docker\s+login|podman\s+login|7z)\b.*\s-p\s*\S/i,
  /\b(?:curl|wget)\b.*\s-(?:u|b)\s*\S|\bredis-cli\b.*\s-a\s*\S/i,
  /\b(?:chpasswd|sshpass|ConvertTo-SecureString)\b|\|\s*sudo\s+-\w*S/i,
  /--password-stdin\b|\b(?:set|setx)\s+(?:-[a-z]+\s+)?[\w-]*(?:password|token|secret|api[-_]?key)\s+\S/i,
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[baprs]-|AKIA)[\w-]{12,}/,
];

export function safeForCompletion(text: string): boolean {
  return Boolean(text) && text.length <= 2000 && !/^\s/.test(text) && !unsafeText.test(text) && !secrets.some((re) => re.test(text));
}

/** Covers pasted answers too, even where the terminal doesn't echo the password. */
export function sensitivePrompt(text: string): boolean {
  return /(?:password|passphrase|passcode|\bpin\b|token|verification code|one.time code|密码|口令|验证码|密钥).{0,256}[:：]\s*$/i.test(text);
}
