// A subset of Bruno's in-memory collection model (@usebruno/schema). The importers build this
// model the way Bruno's converters do, and `toOpenCollection.ts` turns it into OpenCollection the
// way Bruno's file store writes it, so an import here produces the files Bruno would write.

export interface BKeyValue {
  name: string;
  value: string;
  enabled?: boolean;
  description?: string;
}

export interface BParam extends BKeyValue {
  type: "query" | "path";
}

export interface BMultipartEntry {
  name: string;
  type: "text" | "file";
  value: string | string[];
  contentType?: string;
  enabled?: boolean;
  description?: string;
}

export interface BFileEntry {
  filePath: string;
  contentType: string;
  selected: boolean;
  description?: string;
}

export type BBodyMode =
  | "none"
  | "json"
  | "text"
  | "xml"
  | "sparql"
  | "formUrlEncoded"
  | "multipartForm"
  | "file"
  | "graphql"
  | "grpc"
  | "ws";

export interface BBody {
  mode: BBodyMode;
  json?: string | null;
  text?: string | null;
  xml?: string | null;
  sparql?: string | null;
  formUrlEncoded?: BKeyValue[];
  multipartForm?: BMultipartEntry[];
  file?: BFileEntry[];
  graphql?: { query?: string; variables?: string } | null;
  grpc?: { name?: string; content?: string }[];
  ws?: { name?: string; type?: string; content?: string; selected?: boolean }[];
}

export interface BOAuth2AdditionalParam {
  name: string;
  value: string;
  sendIn: "headers" | "queryparams" | "body";
  enabled?: boolean;
}

export interface BOAuth2 {
  grantType: string;
  username?: string | null;
  password?: string | null;
  callbackUrl?: string | null;
  authorizationUrl?: string | null;
  accessTokenUrl?: string | null;
  refreshTokenUrl?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  scope?: string | null;
  state?: string | null;
  pkce?: boolean | null;
  credentialsPlacement?: string | null;
  credentialsId?: string | null;
  tokenPlacement?: string | null;
  tokenHeaderPrefix?: string | null;
  tokenQueryKey?: string | null;
  tokenSource?: string | null;
  autoFetchToken?: boolean | null;
  autoRefreshToken?: boolean | null;
  additionalParameters?: {
    authorization?: BOAuth2AdditionalParam[];
    token?: BOAuth2AdditionalParam[];
    refresh?: BOAuth2AdditionalParam[];
  } | null;
}

export interface BOAuth1 {
  consumerKey?: string | null;
  consumerSecret?: string | null;
  accessToken?: string | null;
  accessTokenSecret?: string | null;
  callbackUrl?: string | null;
  verifier?: string | null;
  signatureMethod?: string | null;
  privateKey?: string | null;
  privateKeyType?: "text" | "file";
  timestamp?: string | null;
  nonce?: string | null;
  version?: string | null;
  realm?: string | null;
  placement?: string | null;
  includeBodyHash?: boolean;
}

export interface BAuth {
  mode: string;
  basic?: { username?: string | null; password?: string | null } | null;
  bearer?: { token?: string | null } | null;
  digest?: { username?: string | null; password?: string | null } | null;
  ntlm?: { username?: string | null; password?: string | null; domain?: string | null } | null;
  wsse?: { username?: string | null; password?: string | null } | null;
  apikey?: { key?: string | null; value?: string | null; placement?: string | null } | null;
  awsv4?: {
    accessKeyId?: string | null;
    secretAccessKey?: string | null;
    sessionToken?: string | null;
    service?: string | null;
    region?: string | null;
    profileName?: string | null;
  } | null;
  oauth1?: BOAuth1 | null;
  oauth2?: BOAuth2 | null;
  akamaiEdgegrid?: {
    accessToken?: string;
    clientToken?: string;
    clientSecret?: string;
    nonce?: string;
    timestamp?: string;
    baseURL?: string;
    headersToSign?: string;
    maxBodySize?: number | null;
  } | null;
}

export interface BVariable {
  name: string;
  value: unknown;
  enabled?: boolean;
  description?: string;
  /** Post-response variable scoped to the request (`@name` in .bru). */
  local?: boolean;
  dataType?: "string" | "number" | "boolean" | "object";
}

export interface BScript {
  req?: string | null;
  res?: string | null;
  beforeCallStart?: string | null;
  beforeMessageSend?: string | null;
  afterMessageReceive?: string | null;
  afterCallEnd?: string | null;
}

/** Headers, auth, variables and scripts shared by requests (collection / folder level). */
export interface BRequestDefaults {
  headers?: BKeyValue[];
  auth?: BAuth;
  vars?: { req?: BVariable[]; res?: BVariable[] };
  script?: BScript;
  tests?: string | null;
}

export interface BRequest extends BRequestDefaults {
  method: string;
  url: string;
  params?: BParam[];
  body?: BBody;
  assertions?: BKeyValue[];
  docs?: string | null;
  /** gRPC */
  methodType?: string;
  protoPath?: string;
}

export interface BExample {
  name: string;
  description?: string;
  request?: {
    url?: string;
    method?: string;
    headers?: BKeyValue[];
    params?: BParam[];
    body?: BBody;
  };
  response?: {
    status?: number | string | null;
    statusText?: string | null;
    headers?: BKeyValue[];
    body?: { type?: string; content?: unknown };
  };
}

export type BItemType = "http-request" | "graphql-request" | "grpc-request" | "ws-request" | "folder";

export interface BFolderRoot {
  meta?: { name?: string; seq?: number; tags?: string[] };
  request?: BRequestDefaults;
  docs?: string | null;
}

export interface BItem {
  type: BItemType;
  name: string;
  seq?: number;
  tags?: string[];
  description?: string;
  settings?: Record<string, unknown>;
  request?: BRequest;
  examples?: BExample[];
  /** Folder only */
  items?: BItem[];
  root?: BFolderRoot;
}

export interface BEnvironmentVariable {
  name: string;
  value: unknown;
  enabled?: boolean;
  secret?: boolean;
  description?: string;
  dataType?: "string" | "number" | "boolean" | "object";
}

export interface BEnvironment {
  name: string;
  color?: string;
  extends?: string | string[];
  variables: BEnvironmentVariable[];
}

/** bruno.json / the collection-level settings Bruno writes into opencollection.yml. */
export interface BConfig {
  name?: string;
  version?: string;
  ignore?: string[];
  scripts?: { flow?: string; additionalContextRoots?: string[] };
  presets?: { requestType?: string; requestUrl?: string; defaultEnvironment?: string };
  protobuf?: { protoFiles?: { path: string }[]; importPaths?: { path: string; enabled?: boolean }[] };
  proxy?: Record<string, unknown>;
  clientCertificates?: { certs?: Record<string, unknown>[] };
}

export interface BCollection {
  name: string;
  items: BItem[];
  environments: BEnvironment[];
  root?: BFolderRoot;
  brunoConfig?: BConfig;
}

export const emptyAuth = (mode = "inherit"): BAuth => ({ mode });

export const emptyBody = (): BBody => ({
  mode: "none",
  json: null,
  text: null,
  xml: null,
  formUrlEncoded: [],
  multipartForm: [],
  file: [],
});

/** The bruno.json Bruno creates for an imported collection (bruno-electron `getBrunoJsonConfig`). */
export const importedBrunoConfig = (name: string): BConfig => ({
  name,
  ignore: ["node_modules", ".git"],
});
