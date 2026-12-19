/**
 * Installs Claude Code / Codex / Antigravity CLI hooks for Nexterm.
 *
 * One script (~/.nexterm/agent-state.sh) maps a hook event to a state and sends
 * it: to the local endpoint when NEXTERM_AGENT_URL is set (local shells), else as
 * OSC 7501 to the tty of the agent (SSH sessions; Herdr-compatible format).
 */

export const HOOK_MARK = ".nexterm/agent-state.sh";
export const WINDOWS_HOOK_MARK = ".nexterm/agent-state.ps1";

export const AGENT_STATE_SCRIPT = `#!/bin/sh
# Nexterm: report an AI agent's state to the terminal tab.
# Usage: agent-state.sh <app> <hook-event>   (hook JSON on stdin)
app="$1"; event="$2"; kind=""
input=$(cat 2>/dev/null)
sid=""
if command -v python3 >/dev/null 2>&1; then
  sid=$(printf '%s' "$input" | python3 -c 'import sys,json,re
o=json.load(sys.stdin)
s=o.get("session_id") or o.get("sessionId") or o.get("conversationId") or o.get("conversation_id") or ""
if not o.get("agent_id") and re.fullmatch("[a-zA-Z0-9_-]{1,160}",s): print(s)' 2>/dev/null)
fi
case "$app" in claude|codex|agy) ;; *) exit 0 ;; esac
case "$event" in
  ContextWindow)
    [ "$app" = claude ] || exit 0
    usage=$(printf '%s' "$input" | python3 -c 'import sys,json
w=json.load(sys.stdin).get("context_window") or {}
n=w.get("context_window_size")
u=w.get("current_usage") or {}
if type(n) is int and 0<n<=1000000000:
 used=sum(u.get(k) or 0 for k in ("input_tokens","cache_creation_input_tokens","cache_read_input_tokens"))
 if type(used) is int and 0<=used<=1000000000: print(str(used)+" / "+str(n))' 2>/dev/null)
    if [ -n "$usage" ]; then printf 'Context: %s\\n' "$usage"; fi
    exit 0 ;;
  SessionStart) state=idle ;;
  UserPromptSubmit|PostToolUse|SubagentStart|PreInvocation) state=working ;;
  PreToolUse)
    case "$input" in
      *AskUserQuestion*|*ExitPlanMode*) state=blocked; kind=question ;;
      *) state=working ;;
    esac ;;
  PermissionRequest) state=blocked; kind=permission ;;
  Notification)
    case "$input" in
      *permission_prompt*) state=blocked; kind=permission ;;
      *elicitation_dialog*) state=blocked; kind=question ;;
      *idle_prompt*) state=idle ;;
      *) exit 0 ;;
    esac ;;
  Stop)
    state=done
    if [ "$app" = agy ]; then
      if printf '%s' "$input" | grep -Eq '"terminationReason"[[:space:]]*:[[:space:]]*"ERROR"'; then state=error
      elif printf '%s' "$input" | grep -Eq '"terminationReason"[[:space:]]*:[[:space:]]*"USER_CANCELED"'; then state=idle
      fi
    fi ;;
  StopFailure) state=error ;;
  SessionEnd) state=clear ;;
  *) exit 0 ;;
esac
# Codex wants JSON from a Stop hook; harmless for Claude Code.
if [ "$app" = agy ]; then printf '{}\\n'
elif [ "$event" = Stop ]; then printf '{"continue":true}\\n'
fi

if [ -n "$NEXTERM_AGENT_URL" ] && [ -n "$NEXTERM_PANE_ID" ]; then
  url="$NEXTERM_AGENT_URL&pane=$NEXTERM_PANE_ID&app=$app&state=$state&kind=$kind&sid=$sid"
  # WSL NAT cannot normally reach the Windows loopback listener from Linux.
  if [ -n "$WSL_INTEROP" ] && command -v curl.exe >/dev/null 2>&1; then
    curl.exe --noproxy '*' -fsS -m 2 -o /dev/null "$url" 2>/dev/null && exit 0
  fi
  if command -v curl >/dev/null 2>&1; then
    curl --noproxy '*' -fsS -m 2 -o /dev/null "$url" 2>/dev/null && exit 0
  fi
fi

seq=$(printf '\\033]7501;:state=%s%s:app=%s:sid=%s\\033\\\\' "$state" "\${kind:+:kind=$kind}" "$app" "$sid")
# Hooks may run without a controlling terminal: find the agent's tty up the process tree.
p=$PPID; i=0
while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null && [ $i -lt 8 ]; do
  t=$(ps -o tty= -p "$p" 2>/dev/null | tr -d ' ')
  case "$t" in
    ""|"?"|"??") ;;
    *) t="/dev/\${t#/dev/}"; if [ -w "$t" ]; then printf '%s' "$seq" > "$t" 2>/dev/null && exit 0; fi ;;
  esac
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' '); i=$((i+1))
done
printf '%s' "$seq" > /dev/tty 2>/dev/null
exit 0
`;

/** Windows hooks run under either cmd or a POSIX shell; use a native script. */
export const WINDOWS_AGENT_STATE_SCRIPT = `param([string]$app, [string]$eventName)
$inputJson = [Console]::In.ReadToEnd()
$kind = ''
if ($app -notin 'claude', 'codex', 'agy') { exit 0 }
switch ($eventName) {
  'ContextWindow' {
    try {
      $w = ($inputJson | ConvertFrom-Json).context_window
      $n = [long]$w.context_window_size
      $u = $w.current_usage
      $used = [long]$u.input_tokens + [long]$u.cache_creation_input_tokens + [long]$u.cache_read_input_tokens
      if ($n -gt 0 -and $n -le 1000000000 -and $used -ge 0 -and $used -le 1000000000) {
        [Console]::Out.WriteLine("Context: $used / $n")
      }
    } catch { }
    exit 0
  }
  'SessionStart' { $state = 'idle' }
  { $_ -in 'UserPromptSubmit', 'PostToolUse', 'SubagentStart', 'PreInvocation' } { $state = 'working' }
  'PreToolUse' { if ($inputJson -match 'AskUserQuestion|ExitPlanMode') { $state = 'blocked'; $kind = 'question' } else { $state = 'working' } }
  'PermissionRequest' { $state = 'blocked'; $kind = 'permission' }
  'Notification' {
    if ($inputJson -match 'permission_prompt') { $state = 'blocked'; $kind = 'permission' }
    elseif ($inputJson -match 'elicitation_dialog') { $state = 'blocked'; $kind = 'question' }
    elseif ($inputJson -match 'idle_prompt') { $state = 'idle' }
    else { exit 0 }
  }
  'Stop' {
    $state = 'done'
    if ($app -eq 'agy') {
      try {
        switch (($inputJson | ConvertFrom-Json).terminationReason) {
          'ERROR' { $state = 'error' }
          'USER_CANCELED' { $state = 'idle' }
        }
      } catch { }
    }
  }
  'StopFailure' { $state = 'error' }
  'SessionEnd' { $state = 'clear' }
  default { exit 0 }
}
if ($app -eq 'agy') { [Console]::Out.WriteLine('{}') }
elseif ($eventName -eq 'Stop') { [Console]::Out.WriteLine('{"continue":true}') }
if ($env:NEXTERM_AGENT_URL -and $env:NEXTERM_PANE_ID) {
  $sid = ''
  try {
    $msg = $inputJson | ConvertFrom-Json
    if (!$msg.agent_id) {
      foreach ($id in @($msg.session_id, $msg.sessionId, $msg.conversationId, $msg.conversation_id)) {
        if ($id -match '^[a-zA-Z0-9_-]{1,160}$') { $sid = $id; break }
      }
    }
  } catch { }
  $url = $env:NEXTERM_AGENT_URL + '&pane=' + [uri]::EscapeDataString($env:NEXTERM_PANE_ID) + '&app=' + [uri]::EscapeDataString($app) + '&state=' + $state + '&kind=' + $kind
  $url += '&sid=' + $sid
  try {
    $request = [System.Net.WebRequest]::Create($url)
    $request.Proxy = $null
    $request.Timeout = 2000
    $response = $request.GetResponse()
    $response.Close()
  } catch { }
}
exit 0
`;

const CLAUDE_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Notification",
  "Stop",
  "StopFailure",
  "SessionEnd",
];
/** Codex uses Claude's hook format; only the events it documents. */
const CODEX_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"];
const AGY_EVENTS = ["SessionStart", "PreInvocation", "Stop"];
const AGY_HOOK_NAME = "nexterm-agent-state";
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PermissionRequest"]);

interface HookGroup {
  matcher?: string;
  hooks?: { type?: string; command?: string; timeout?: number }[];
}
type HooksFile = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>;

function parse(text: string | null | undefined, file: string): Record<string, unknown> {
  if (!text || !text.trim()) return {};
  try {
    const v = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // fall through
  }
  throw new Error(`${file} 不是有效的 JSON，未修改`);
}

const isGroup = (g: unknown): g is HookGroup =>
  Boolean(g) && typeof g === "object" && !Array.isArray(g) && Array.isArray((g as HookGroup).hooks ?? []);

const ours = (g: HookGroup) => (g.hooks ?? []).some((h) => ((h.command ?? "").includes(HOOK_MARK) || (h.command ?? "").includes(WINDOWS_HOOK_MARK)));

const hookCommand = (app: string, event: string, windows: boolean) => windows
  ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& (Join-Path ([Environment]::GetFolderPath('UserProfile')) '${WINDOWS_HOOK_MARK}') ${app} ${event}"`
  : `sh "$HOME/${HOOK_MARK}" ${app} ${event}`;

/** Remove our hook entries, then add them again when `install`. Other hooks are kept. */
function mergeHooks(text: string | null | undefined, file: string, app: string, events: string[], install: boolean, windows = false): string {
  const doc = parse(text, file) as HooksFile;
  if (doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks))) {
    throw new Error(`${file} 的 hooks 不是对象，未修改`);
  }
  const hooks: Record<string, HookGroup[]> = { ...(doc.hooks ?? {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    // Not a list of matcher groups (a setting, or something we do not understand): keep as is.
    if (!Array.isArray(groups) || !groups.every(isGroup) || !groups.some(ours)) continue;
    const kept = groups.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !ours({ hooks: [h] })) })).filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (install) {
    for (const event of events) {
      const group: HookGroup = {
        ...(TOOL_EVENTS.has(event) ? { matcher: "*" } : {}),
        hooks: [{ type: "command", command: hookCommand(app, event, windows), timeout: 5 }],
      };
      hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), group];
    }
  }
  const next: HooksFile = { ...doc, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return `${JSON.stringify(next, null, 2)}\n`;
}

const contextCommand = (windows:boolean) => hookCommand("claude","ContextWindow",windows);
export function contextLineState(text:string|null|undefined): "missing"|"installed"|"custom" {
  const line = parse(text,"settings.json").statusLine as {type?:string;command?:string}|undefined;
  if (line == null) return "missing";
  return line.type==="command" && [contextCommand(false),contextCommand(true)].includes(line.command || "") ? "installed" : "custom";
}

export function mergeContextLine(text:string|null|undefined, install:boolean, windows=false) {
  const state=contextLineState(text);
  if (state==="custom") return text!;
  const doc=parse(text,"settings.json");
  if (install) doc.statusLine={type:"command",command:contextCommand(windows)};
  else delete doc.statusLine;
  return JSON.stringify(doc,null,2)+"\n";
}

export function mergeClaudeSettings(text:string|null|undefined, install:boolean, windows=false) {
  const merged=mergeHooks(text,"settings.json","claude",CLAUDE_EVENTS,install,windows);
  return !install && contextLineState(merged)==="installed" ? mergeContextLine(merged,false,windows) : merged;
}
export const mergeCodexHooks = (text: string | null | undefined, install: boolean, windows = false) =>
  mergeHooks(text, "hooks.json", "codex", CODEX_EVENTS, install, windows);

function agyHookEntry(doc: Record<string, unknown>): Record<string, unknown> | undefined {
  const entry = doc[AGY_HOOK_NAME] as Record<string, unknown> | undefined;
  return AGY_EVENTS.some((event) => {
    const handlers = entry?.[event];
    return Array.isArray(handlers) && handlers.some((h) =>
      h?.command === hookCommand("agy", event, false) || h?.command === hookCommand("agy", event, true));
  }) ? entry : undefined;
}

export function hasAgyHooks(text: string | null | undefined): boolean {
  try {
    return Boolean(agyHookEntry(parse(text, "hooks.json")));
  } catch {
    return false;
  }
}

/** Antigravity registers named hooks, with flat handlers for lifecycle events. */
export function mergeAgyHooks(text: string | null | undefined, install: boolean, windows = false): string {
  const doc = parse(text, "Antigravity CLI hooks.json");
  if (install) {
    if (AGY_HOOK_NAME in doc && !agyHookEntry(doc)) {
      throw new Error(`Antigravity CLI hooks.json 中已存在同名 hook「${AGY_HOOK_NAME}」，未修改`);
    }
    doc[AGY_HOOK_NAME] = Object.fromEntries(AGY_EVENTS.map((event) =>
      [event, [{ type: "command", command: hookCommand("agy", event, windows), timeout: 5 }]]));
  } else if (agyHookEntry(doc)) {
    delete doc[AGY_HOOK_NAME];
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function hasOurHooks(text: string | null | undefined): boolean {
  try {
    const doc = parse(text, "") as HooksFile;
    return Object.values(doc.hooks ?? {}).some((groups) => Array.isArray(groups) && groups.some((g) => isGroup(g) && ours(g)));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- remote (SSH exec)

export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromBase64(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const SEP = "@@WTN@@";
const CLAUDE_DIR = '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';
const CODEX_DIR = '"${CODEX_HOME:-$HOME/.codex}"';
const AGY_DIR = '"$HOME/.gemini/antigravity-cli"';
const AGY_CONFIG_DIR = '"$HOME/.gemini/config"';

/** Prints the config files (base64) and which agent directories exist. */
export const REMOTE_READ = [
  `for f in ${CLAUDE_DIR}/settings.json ${CODEX_DIR}/hooks.json "$HOME/${HOOK_MARK}" ${AGY_CONFIG_DIR}/hooks.json; do`,
  `  printf '%s\\n' '${SEP}'; if [ -f "$f" ]; then base64 < "$f" | tr -d '\\n'; fi; echo`,
  `done`,
  `printf '%s\\n' '${SEP}'`,
  `[ -d ${CLAUDE_DIR} ] && echo claude-dir`,
  `[ -d ${CODEX_DIR} ] && echo codex-dir`,
  `[ -d ${AGY_DIR} ] && echo agy-dir`,
  `command -v base64 >/dev/null && echo has-base64`,
  `true`,
].join("\n");

export interface RemoteHookFiles {
  claudeDir: boolean;
  codexDir: boolean;
  agyDir: boolean;
  claudeSettings: string | null;
  codexHooks: string | null;
  agyHooks: string | null;
  script: string | null;
  hasBase64: boolean;
}

export function parseRemoteRead(out: string): RemoteHookFiles {
  const parts = out.split(`${SEP}\n`);
  const file = (s: string | undefined) => (s && s.trim() ? fromBase64(s.trim()) : null);
  // The flags are the last part; the files come before it.
  const flags = parts.length > 4 ? parts[parts.length - 1] : "";
  return {
    claudeSettings: file(parts[1]),
    codexHooks: file(parts[2]),
    script: file(parts[3]),
    agyHooks: parts.length > 5 ? file(parts[4]) : null,
    claudeDir: /claude-dir/.test(flags),
    codexDir: /codex-dir/.test(flags),
    agyDir: /agy-dir/.test(flags),
    hasBase64: /has-base64/.test(flags),
  };
}

const writeFile = (dir: string, name: string, content: string) =>
  `[ -f ${dir}/${name} ] && [ ! -f ${dir}/${name}.nexterm-bak ] && cp ${dir}/${name} ${dir}/${name}.nexterm-bak; ` +
  `printf '%s' '${toBase64(content)}' | base64 -d > ${dir}/${name}.wtn-tmp && mv ${dir}/${name}.wtn-tmp ${dir}/${name}`;

/**
 * Shell command that writes (or with null script, removes) the hook files. */
export function remoteWrite(script: string | null, claude: string | null, codex: string | null, agy: string | null = null): string {
  const lines = ["set -e"];
  if (script) {
    lines.push(
      `mkdir -p "$HOME/.nexterm"`,
      `printf '%s' '${toBase64(script)}' | base64 -d > "$HOME/${HOOK_MARK}"`,
      `chmod +x "$HOME/${HOOK_MARK}"`
    );
  } else {
    lines.push(`rm -f "$HOME/${HOOK_MARK}"`);
  }
  if (claude !== null) lines.push(writeFile(CLAUDE_DIR, "settings.json", claude));
  if (codex !== null) lines.push(writeFile(CODEX_DIR, "hooks.json", codex));
  if (agy !== null) lines.push(`mkdir -p ${AGY_CONFIG_DIR}`, writeFile(AGY_CONFIG_DIR, "hooks.json", agy));
  lines.push("echo WTN-OK");
  return lines.join("\n");
}

/** A single installer for any POSIX shell, including WSL and serial consoles. */
export function posixHookCommand(install: boolean): string {
  const config = JSON.stringify({
    script: AGENT_STATE_SCRIPT, install, claude: CLAUDE_EVENTS, codex: CODEX_EVENTS,
    tools: [...TOOL_EVENTS], agy: JSON.parse(mergeAgyHooks(null, true)), agyName: AGY_HOOK_NAME,
  });
  const source = `import base64,json,os,pathlib,shutil,sys
c=json.loads(base64.b64decode('${toBase64(config)}'))
home=pathlib.Path.home()
script=home/'.nexterm'/'agent-state.sh'
agy_dir=home/'.gemini'/'antigravity-cli'
targets=[(pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or home/'.claude')/'settings.json','claude'),(pathlib.Path(os.environ.get('CODEX_HOME') or home/'.codex')/'hooks.json','codex')]
mark=lambda h: isinstance(h,dict) and ('.nexterm/agent-state.sh' in h.get('command','') or '.nexterm/agent-state.ps1' in h.get('command',''))
isgroup=lambda g: isinstance(g,dict) and isinstance(g.get('hooks',[]),list)
changes=[]
for path,app in targets:
    if not path.parent.is_dir(): continue
    doc=json.loads(path.read_text(encoding='utf-8-sig')) if path.exists() else {}
    if not isinstance(doc,dict) or not isinstance(doc.get('hooks',{}),dict): raise ValueError(str(path)+': invalid hooks object')
    hooks=doc.get('hooks',{})
    for event,groups in list(hooks.items()):
        if not isinstance(groups,list) or not all(isgroup(g) for g in groups): continue
        if not any(mark(h) for g in groups for h in g.get('hooks',[])): continue
        kept=[]
        for group in groups:
            group=dict(group)
            group['hooks']=[h for h in group.get('hooks',[]) if not mark(h)]
            if group['hooks']: kept.append(group)
        if kept: hooks[event]=kept
        else: del hooks[event]
    if c['install']:
        for event in c[app]:
            hook={'type':'command','command':'sh "$HOME/.nexterm/agent-state.sh" '+app+' '+event,'timeout':5}
            group={'hooks':[hook]}
            if event in c['tools']: group={'matcher':'*',**group}
            if not isinstance(hooks.get(event),list): hooks[event]=[]
            hooks[event].append(group)
    if hooks: doc['hooks']=hooks
    else: doc.pop('hooks',None)
    if app=='claude' and not c['install'] and (doc.get('statusLine') or {})=={'type':'command','command':'sh "$HOME/.nexterm/agent-state.sh" claude ContextWindow'}:
        del doc['statusLine']
    changes.append((path,json.dumps(doc,ensure_ascii=False,indent=2)+'\\n'))
agy=home/'.gemini'/'config'/'hooks.json'
use_agy=agy_dir.is_dir() if c['install'] else agy.is_file()
if use_agy:
    doc=json.loads(agy.read_text(encoding='utf-8-sig')) if agy.is_file() else {}
    if not isinstance(doc,dict): raise ValueError(str(agy)+': invalid hooks object')
    name=c['agyName']
    entry=doc.get(name)
    owned=isinstance(entry,dict) and any(
        mark(handler) and handler['command'].endswith(' agy '+event+('"' if '.ps1' in handler['command'] else ''))
        for event in c['agy'][name] if isinstance(entry.get(event),list) for handler in entry[event])
    if c['install']:
        if name in doc and not owned: raise ValueError(str(agy)+': hook name '+name+' is already in use')
        doc.update(c['agy'])
        changes.append((agy,json.dumps(doc,ensure_ascii=False,indent=2)+'\\n'))
    elif owned:
        del doc[name]
        changes.append((agy,json.dumps(doc,ensure_ascii=False,indent=2)+'\\n'))
if c['install'] and not changes: raise SystemExit('No Claude Code, Codex or Antigravity CLI configuration directory found')
if c['install']:
    script.parent.mkdir(parents=True,exist_ok=True)
    script.write_text(c['script'],encoding='utf-8')
else: script.unlink(missing_ok=True)
for path,content in changes:
    path.parent.mkdir(parents=True,exist_ok=True)
    backup=path.with_name(path.name+'.nexterm-bak')
    if path.exists() and not backup.exists(): shutil.copy2(path,backup)
    temp=path.with_name(path.name+'.wtn-tmp')
    temp.write_text(content,encoding='utf-8')
    temp.replace(path)
print('Nexterm agent hooks '+('installed' if c['install'] else 'removed')+'; restart the agent.')`;
  return `python3 -c "import base64;exec(base64.b64decode('${toBase64(source)}'))"`;
}

// ---------------------------------------------------------------- install status

/**
 * installed: our hooks are in the agent's config; missing: not; absent: agent not used
 * there; custom: the user has their own hooks file, left alone.
 */
export type AgentHookState = "installed" | "missing" | "absent" | "custom";

export interface HookStatus {
  claude: AgentHookState;
  codex: AgentHookState;
  agy: AgentHookState;
  /** Installed, but the script is from an older Nexterm (reinstall to update). */
  outdated: boolean;
}

export function hookStatus(f: {
  claudeDir: boolean;
  codexDir: boolean;
  agyDir?: boolean;
  claudeSettings: string | null;
  codexHooks: string | null;
  agyHooks?: string | null;
  script: string | null;
  windows?: boolean;
}): HookStatus {
  const state = (dir: boolean, text: string | null): AgentHookState =>
    hasOurHooks(text) && f.script !== null ? "installed" : dir ? "missing" : "absent";
  const claude = state(f.claudeDir, f.claudeSettings);
  const codex = state(f.codexDir, f.codexHooks);
  const agy: AgentHookState = hasAgyHooks(f.agyHooks) && f.script !== null ? "installed" : f.agyDir ? "missing" : "absent";
  const status = { claude, codex, agy };
  const any = anyInstalled(status);
  const outdated = any && f.script !== (f.windows ? WINDOWS_AGENT_STATE_SCRIPT : AGENT_STATE_SCRIPT);
  return { ...status, outdated };
}

export const anyInstalled = (h: Omit<HookStatus, "outdated"> | null | undefined) =>
  Boolean(h && (h.claude === "installed" || h.codex === "installed" || h.agy === "installed"));
