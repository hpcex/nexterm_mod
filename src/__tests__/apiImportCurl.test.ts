import { describe, expect, it } from "vitest";
import { curlToRequest, looksLikeCurl } from "../utils/apiImport/curl";
import { detectDialect, splitCommands, tokenizeShell } from "../utils/apiImport/shellWords";
import { preparedFromRequest } from "../utils/apiExport/prepare";
import { toCurl, toCurlCmd } from "../utils/apiExport/snippets";
import type { PreparedRequest } from "../utils/apiExport/types";

type Obj = Record<string, any>;
const http = (text: string, warnings: string[] = []) => curlToRequest(text, warnings).json as Obj;

describe("shell words", () => {
  it("splits bash quoting, ANSI-C strings and continuations", () => {
    const words = tokenizeShell(`curl 'https://x/?a=1&b=2' \\\n  -H "X-A: \\"q\\" \\$HOME" --data-raw $'line1\\nit\\'s' -d a\\ b`).map((t) => t.text);
    expect(words).toEqual(["curl", "https://x/?a=1&b=2", "-H", 'X-A: "q" $HOME', "--data-raw", "line1\nit's", "-d", "a b"]);
  });

  it("reads Chrome's cmd format (^ escapes, ^ continuations, C runtime quotes)", () => {
    const text = 'curl ^"https://example.com/api?x=1^&y=2^" ^\n  -H ^"content-type: application/json^" ^\n  --data-raw ^"^{^\\^"name^\\^":^\\^"a b^\\^"^}^"';
    expect(detectDialect(text)).toBe("cmd");
    const words = tokenizeShell(text).map((t) => t.text);
    expect(words).toEqual(["curl", "https://example.com/api?x=1&y=2", "-H", "content-type: application/json", "--data-raw", '{"name":"a b"}']);
  });

  it("reads PowerShell quoting and backtick continuations", () => {
    const text = "curl.exe 'https://x/a' `\n  -H 'It''s: ok' `\n  -d \"a`tb\"";
    expect(detectDialect(text)).toBe("powershell");
    expect(tokenizeShell(text).map((t) => t.text)).toEqual(["curl.exe", "https://x/a", "-H", "It's: ok", "-d", "a\tb"]);
  });

  it("splits pipelines into commands", () => {
    expect(splitCommands("echo '{}' | grpcurl -d @ host:1 a.B/C && echo done")).toEqual([
      ["echo", "{}"],
      ["grpcurl", "-d", "@", "host:1", "a.B/C"],
      ["echo", "done"],
    ]);
  });
});

describe("looksLikeCurl", () => {
  it("accepts curl commands", () => {
    expect(looksLikeCurl("curl https://example.com")).toBe(true);
    expect(looksLikeCurl("  $ curl -X POST https://example.com")).toBe(true);
    expect(looksLikeCurl("curl.exe 'https://example.com'")).toBe(true);
  });
  it("rejects other text", () => {
    expect(looksLikeCurl("https://example.com")).toBe(false);
    expect(looksLikeCurl("curl")).toBe(false);
    expect(looksLikeCurl("curling is a sport")).toBe(false);
    expect(looksLikeCurl("wget https://x")).toBe(false);
  });
});

describe("curlToRequest", () => {
  it("imports a JSON POST from Chrome (bash)", () => {
    const item = curlToRequest(`curl 'https://api.example.com/users?page=2' \\
  -H 'accept: application/json' \\
  -H 'content-type: application/json' \\
  -H 'cookie: sid=abc; theme=dark' \\
  --data-raw '{"name":"Ada"}' \\
  --compressed`);
    expect(item.kind).toBe("request");
    expect(item.name).toBe("POST /users");
    const json = item.json as Obj;
    expect(json.info).toEqual({ name: "POST /users", type: "http", seq: 1 });
    expect(json.http).toEqual({
      method: "POST",
      url: "https://api.example.com/users?page=2",
      headers: [
        { name: "accept", value: "application/json" },
        { name: "content-type", value: "application/json" },
        { name: "cookie", value: "sid=abc; theme=dark" },
        { name: "Accept-Encoding", value: "deflate, gzip, br, zstd" },
      ],
      params: [{ name: "page", value: "2", type: "query" }],
      body: { type: "json", data: '{"name":"Ada"}' },
    });
    expect(json.settings).toEqual({ encodeUrl: true, timeout: 0, followRedirects: true, maxRedirects: 5, forwardAuthorizationHeader: true });
  });

  it("defaults to GET and adds a scheme", () => {
    const json = http("curl localhost:8080/health");
    expect(json.http.method).toBe("GET");
    expect(json.http.url).toBe("http://localhost:8080/health");
    expect(json.http.body).toBeUndefined();
  });

  it("handles -X, bundled short flags and attached values", () => {
    const json = http("curl -sSL -XPATCH -HX-A:1 https://x.io/a -d'{\"a\":1}'");
    expect(json.http.method).toBe("PATCH");
    expect(json.http.headers).toEqual([{ name: "X-A", value: "1" }]);
    expect(json.http.body).toEqual({ type: "json", data: '{"a":1}' });
  });

  it("turns -d key=value pairs into a form body", () => {
    const json = http("curl https://x.io/login -d 'user=ada' -d 'pass=p%40ss+word'");
    expect(json.http.method).toBe("POST");
    expect(json.http.body).toEqual({
      type: "form-urlencoded",
      data: [
        { name: "user", value: "ada" },
        { name: "pass", value: "p@ss word" },
      ],
    });
  });

  it("encodes --data-urlencode values", () => {
    const json = http("curl https://x.io/q --data-urlencode 'q=a b&c' --data-urlencode 'raw'");
    expect(json.http.body.type).toBe("form-urlencoded");
    expect(json.http.body.data).toEqual([
      { name: "q", value: "a b&c" },
      { name: "raw", value: "" },
    ]);
  });

  it("moves data into the query with -G", () => {
    const json = http("curl -G https://x.io/search?x=1 -d q=nexterm -d limit=5");
    expect(json.http.method).toBe("GET");
    expect(json.http.url).toBe("https://x.io/search?x=1&q=nexterm&limit=5");
    expect(json.http.params.map((p: Obj) => p.name)).toEqual(["x", "q", "limit"]);
    expect(json.http.body).toBeUndefined();
  });

  it("imports multipart forms with files and types", () => {
    const json = http(`curl https://x.io/up -F 'file=@./a b.png;type=image/png' -F 'note=hello' -F 'meta="{\\"a\\":1}";type=application/json' --form-string 'raw=@not-a-file'`);
    expect(json.http.body).toEqual({
      type: "multipart-form",
      data: [
        { name: "file", type: "file", value: ["./a b.png"], contentType: "image/png" },
        { name: "note", type: "text", value: "hello" },
        { name: "meta", type: "text", value: '{"a":1}', contentType: "application/json" },
        { name: "raw", type: "text", value: "@not-a-file" },
      ],
    });
  });

  it("maps -u to basic, digest and NTLM auth", () => {
    expect(http("curl -u ada:s3cr:et https://x.io").http.auth).toEqual({ type: "basic", username: "ada", password: "s3cr:et" });
    expect(http("curl --digest -u ada:pw https://x.io").http.auth).toEqual({ type: "digest", username: "ada", password: "pw" });
    expect(http("curl --ntlm -u 'CORP\\ada:pw' https://x.io").http.auth).toEqual({ type: "ntlm", username: "ada", password: "pw", domain: "CORP" });
    expect(http("curl --oauth2-bearer tok https://x.io").http.auth).toEqual({ type: "bearer", token: "tok" });
    const warnings: string[] = [];
    http("curl -u ada https://x.io", warnings);
    expect(warnings.join()).toContain("密码");
  });

  it("maps --aws-sigv4", () => {
    expect(http("curl --aws-sigv4 'aws:amz:us-east-1:s3' -u 'AKID:SECRET' https://s3.amazonaws.com/b").http.auth).toEqual({
      type: "awsv4",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
      sessionToken: "",
      service: "s3",
      region: "us-east-1",
      profileName: "",
    });
  });

  it("maps -A, -e, -b, -I, -T, --json and timeouts", () => {
    const json = http("curl -A 'my agent' -e https://ref.io -b 'a=1' -I https://x.io");
    expect(json.http.method).toBe("HEAD");
    expect(json.http.headers).toEqual([
      { name: "User-Agent", value: "my agent" },
      { name: "Referer", value: "https://ref.io" },
      { name: "Cookie", value: "a=1" },
    ]);
    const upload = http("curl -T ./data.bin https://x.io/put");
    expect(upload.http.method).toBe("PUT");
    expect(upload.http.body).toEqual({ type: "file", data: [{ filePath: "./data.bin", contentType: "", selected: true }] });
    const j = http(`curl --json '{"a":1}' -m 2.5 --max-redirs 3 https://x.io`);
    expect(j.http.headers).toEqual([
      { name: "Content-Type", value: "application/json" },
      { name: "Accept", value: "application/json" },
    ]);
    expect(j.settings.timeout).toBe(2500);
    expect(j.settings.maxRedirects).toBe(3);
  });

  it("reads --data-binary @file as a file body", () => {
    const json = http("curl -H 'Content-Type: application/octet-stream' --data-binary @payload.bin https://x.io");
    expect(json.http.method).toBe("POST");
    expect(json.http.body).toEqual({ type: "file", data: [{ filePath: "payload.bin", contentType: "application/octet-stream", selected: true }] });
  });

  it("detects GraphQL payloads", () => {
    const item = curlToRequest(`curl https://x.io/graphql -H 'content-type: application/json' --data-raw '{"query":"query Q($id: ID!) { user(id: $id) { name } }","variables":{"id":"1"},"operationName":"Q"}'`);
    const json = item.json as Obj;
    expect(json.info.type).toBe("graphql");
    expect(json.graphql.body).toEqual({ query: "query Q($id: ID!) { user(id: $id) { name } }", variables: '{\n  "id": "1"\n}' });
    expect((curlToRequest(`curl https://x.io -d '{"query":"query { a }"}'`, [], { type: "http" }).json as Obj).info.type).toBe("http");
  });

  it("parses Windows cmd and PowerShell commands", () => {
    const cmd = http('curl ^"https://example.com/a?b=1^&c=2^" ^\n  -H ^"Accept: */*^" ^\n  --data-raw ^"x=1^"');
    expect(cmd.http.url).toBe("https://example.com/a?b=1&c=2");
    expect(cmd.http.headers).toEqual([{ name: "Accept", value: "*/*" }]);
    expect(cmd.http.body).toEqual({ type: "form-urlencoded", data: [{ name: "x", value: "1" }] });
    const ps = http("curl.exe -X DELETE `\n  'https://example.com/items/1' `\n  -H 'Authorization: Bearer t'");
    expect(ps.http.method).toBe("DELETE");
    expect(ps.http.headers).toEqual([{ name: "Authorization", value: "Bearer t" }]);
  });

  it("warns about options it cannot keep", () => {
    const warnings: string[] = [];
    http("curl -k -x http://proxy:3128 --cert c.pem --retry 3 --frobnicate https://x.io", warnings);
    expect(warnings).toHaveLength(4);
    expect(warnings.some((w) => w.includes("-k"))).toBe(true);
    expect(warnings.some((w) => w.includes("--frobnicate"))).toBe(true);
  });

  it("rejects text that is not a curl command", () => {
    expect(() => curlToRequest("wget https://x")).toThrow();
    expect(() => curlToRequest("curl -H 'a: b'")).toThrow();
  });
});

describe("curl round trip", () => {
  const roundTrip = (text: string, exporter: (r: PreparedRequest) => string = toCurl) => {
    const first = preparedFromRequest(curlToRequest(text).json);
    const exported = exporter(first);
    const second = preparedFromRequest(curlToRequest(exported).json);
    return { first, second, exported };
  };
  const cases = [
    `curl 'https://api.example.com/users?page=2' -H 'Content-Type: application/json' --data-raw '{"name":"O\\'Brien","note":"a\\nb"}'`,
    "curl -X PUT https://x.io/a -H 'Accept: */*' -H 'X-Empty;' -d 'a=1&b=two%20words'",
    "curl https://x.io/up -F 'file=@./a.png;type=image/png' -F 'n=1' -F 'j=\"{}\";type=application/json'",
    "curl -u 'ada:p@ss' https://x.io/secure --compressed",
    "curl -X DELETE 'https://x.io/items/1?force=true&tag=a%20b'",
    "curl --head https://x.io",
    "curl -H 'Content-Type: text/plain' --data-binary @body.txt https://x.io/raw",
    `curl https://x.io/gql -H 'content-type: application/json' --data-raw '{"query":"{ me { id } }","variables":{"a":[1,2]}}'`,
    `curl https://x.io/win -H 'X-Path: C:\\\\temp\\\\' --data-raw 'say "hi" & 100% done ^ <ok> | !bang\nnext line'`,
  ];
  for (const text of cases) {
    it(`bash: ${text.slice(0, 60)}`, () => {
      const { first, second } = roundTrip(text);
      expect(second).toEqual(first);
    });
    it(`cmd: ${text.slice(0, 60)}`, () => {
      const { first, second, exported } = roundTrip(text, toCurlCmd);
      expect(exported.startsWith('curl ^"')).toBe(true);
      expect(second).toEqual(first);
    });
  }

  it("keeps the semantics of the original command", () => {
    const { first } = roundTrip("curl -u ada:pw -X POST https://x.io/a?b=1 -H 'Content-Type: application/json' -d '{}'");
    expect(first).toEqual({
      method: "POST",
      url: "https://x.io/a?b=1",
      headers: [
        { name: "Content-Type", value: "application/json" },
        { name: "Authorization", value: "Basic YWRhOnB3" },
      ],
      body: { kind: "text", text: "{}" },
    });
  });
});
