import { describe, expect, it } from "vitest";
import { apiCommandIn, apiQuickInput, apiUrlAt, apiUrlIn, isApiUrl, itemUrl } from "../utils/apiLinks";
import { parseQuickConnectInput } from "../utils/quickConnect";

describe("isApiUrl", () => {
  it("takes http(s), ws(s) and grpc(s) URLs with a host", () => {
    for (const url of ["http://localhost:3000", "https://api.example.com/v1?x=1", "ws://10.0.0.1/socket", "wss://h", "grpc://h:50051", "grpcs://h", "http://user:pw@host/"]) {
      expect(isApiUrl(url)).toBe(true);
    }
  });

  it("rejects other schemes, no host and spaces", () => {
    for (const s of ["ssh://host", "ftp://host", "http://", "http:///path", "http://:80/", "http:// host", "localhost:3000", "mysql://root@db/app", ""]) {
      expect(isApiUrl(s)).toBe(false);
    }
  });

  it("can be limited to some schemes", () => {
    expect(isApiUrl("grpc://h", ["http", "https"])).toBe(false);
  });
});

describe("apiUrlAt", () => {
  const line = "  ➜  Local:   http://localhost:5173/ (ready), see https://example.com/docs.";
  it("finds the URL covering a position", () => {
    const at = line.indexOf("localhost");
    expect(apiUrlAt(line, at)).toBe("http://localhost:5173/");
    expect(apiUrlAt(line, line.indexOf("http://"))).toBe("http://localhost:5173/");
    expect(apiUrlAt(line, line.indexOf("docs"))).toBe("https://example.com/docs");
  });

  it("is null beside a URL and for trailing punctuation", () => {
    expect(apiUrlAt(line, 0)).toBeNull();
    expect(apiUrlAt(line, line.indexOf("(ready)"))).toBeNull();
    expect(apiUrlAt(line, line.length - 1)).toBeNull();
    expect(apiUrlAt(line, -1)).toBeNull();
  });

  it("takes WebSocket links, not other schemes", () => {
    expect(apiUrlAt("listening on ws://0.0.0.0:8080", 20)).toBe("ws://0.0.0.0:8080");
    expect(apiUrlAt("connect ssh://root@host", 12)).toBeNull();
    expect(apiUrlAt("ftp://files.example.com", 3)).toBeNull();
  });

  it("keeps balanced parentheses", () => {
    const text = "see (http://h/wiki/A_(b)) now";
    expect(apiUrlAt(text, text.indexOf("wiki"))).toBe("http://h/wiki/A_(b)");
  });
});

describe("apiUrlIn", () => {
  it("takes a selected URL", () => {
    expect(apiUrlIn("  http://127.0.0.1:8000/api, ")).toBe("http://127.0.0.1:8000/api");
    expect(apiUrlIn("http://a http://b")).toBeNull();
    expect(apiUrlIn("not a url")).toBeNull();
  });
});

describe("apiCommandIn", () => {
  it("takes curl, grpcurl and websocat commands", () => {
    expect(apiCommandIn("curl -s http://localhost:8080/health")).toBe("curl -s http://localhost:8080/health");
    expect(apiCommandIn("  grpcurl -plaintext localhost:50051 list.Svc/Get \n")).toBe("grpcurl -plaintext localhost:50051 list.Svc/Get");
    expect(apiCommandIn("websocat ws://localhost:9000")).toBe("websocat ws://localhost:9000");
  });

  it("drops a shell prompt before the command", () => {
    expect(apiCommandIn("root@web-1:~# curl -X POST http://h/x -d '{}'")).toBe("curl -X POST http://h/x -d '{}'");
    expect(apiCommandIn("user@host:~/app$ curl http://h/ \\\n  -H 'a: b'")).toBe("curl http://h/ \\\n  -H 'a: b'");
    expect(apiCommandIn("PS C:\\> curl.exe http://h/")).toBe("curl.exe http://h/");
  });

  it("is null for other text", () => {
    expect(apiCommandIn("")).toBeNull();
    expect(apiCommandIn("ls -la")).toBeNull();
    expect(apiCommandIn("curl")).toBeNull();
    expect(apiCommandIn("echo curl http://h")).toBeNull();
  });
});

describe("apiQuickInput", () => {
  const nodes = [{ id: "1234567890", name: "lab" }];

  it("takes URLs and commands", () => {
    expect(apiQuickInput("http://localhost:3000/api")).toEqual({ url: "http://localhost:3000/api" });
    expect(apiQuickInput("  wss://echo.example.com ")).toEqual({ url: "wss://echo.example.com" });
    expect(apiQuickInput("grpc://10.0.0.5:50051")).toEqual({ url: "grpc://10.0.0.5:50051" });
    expect(apiQuickInput("curl https://h/x -H 'a: b'")).toEqual({ command: "curl https://h/x -H 'a: b'" });
  });

  it("drops the line continuations of a command pasted into one line", () => {
    expect(apiQuickInput("curl http://h/a \\  -H 'a: b' \\  -d '{}'")).toEqual({ command: "curl http://h/a  -H 'a: b'  -d '{}'" });
    expect(apiQuickInput("curl http://h/a \\\n  -H 'a: b'")).toEqual({ command: "curl http://h/a \\\n  -H 'a: b'" });
  });

  it("goes through a node named by a trailing @", () => {
    expect(apiQuickInput("http://10.0.0.5:8080/ @lab", nodes)).toEqual({ url: "http://10.0.0.5:8080/", node: "1234567890" });
    expect(apiQuickInput("curl http://10.0.0.5/ @123 456 7890", nodes)).toEqual({ command: "curl http://10.0.0.5/", node: "1234567890" });
  });

  it("keeps a curl @file that names no node", () => {
    expect(apiQuickInput("curl http://h/upload -d @body.json", nodes)).toEqual({ command: "curl http://h/upload -d @body.json" });
  });

  it("is null for terminal targets", () => {
    for (const s of ["ssh root@host", "user@host:2222", "192.168.1.10", "mysql://root@db/app", "rdp://host", "powershell", ""]) {
      expect(apiQuickInput(s, nodes)).toBeNull();
    }
  });

  it("makes quick connect leave API input alone", () => {
    expect(parseQuickConnectInput("http://localhost:3000")).toBeNull();
    expect(parseQuickConnectInput("curl -s http://localhost:3000")).toBeNull();
    expect(parseQuickConnectInput("http://10.0.0.5 @lab", nodes)).toBeNull();
    expect(parseQuickConnectInput("root@10.0.0.5")?.protocol).toBe("ssh");
  });
});

describe("itemUrl", () => {
  it("reads the URL of each request kind", () => {
    expect(itemUrl({ http: { method: "GET", url: "http://h/x" } })).toBe("http://h/x");
    expect(itemUrl({ grpc: { url: "grpc://h:1" } })).toBe("grpc://h:1");
    expect(itemUrl({ websocket: { url: " ws://h " } })).toBe("ws://h");
    expect(itemUrl({ info: { name: "x" } })).toBeUndefined();
    expect(itemUrl(undefined)).toBeUndefined();
  });
});
