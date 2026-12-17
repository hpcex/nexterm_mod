// The curl check used by the URL bar and quick connect; kept apart from the curl importer so that
// checking pasted text does not load it.

import { programName, splitCommands } from "./shellWords";

/** Whether pasted text is a curl command. */
export const looksLikeCurl = (text: string): boolean => {
  const t = text.trim().replace(/^\$\s+/, "");
  if (!/^curl(?:\.exe)?\s/i.test(t)) return false;
  const commands = splitCommands(t);
  return commands.length > 0 && programName(commands[0][0]) === "curl" && commands[0].length > 1;
};
