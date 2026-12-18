// Interchange shapes between the importers and the backend, which writes them as OpenCollection
// YAML files (the layout Bruno 3.1+ uses):
//   root          -> opencollection.yml
//   environments  -> environments/<name>.yml
//   folder        -> <folder>/folder.yml
//   request json  -> <folder>/<request>.yml
// Every object here has exactly the shape of the file it becomes.

export interface ImportedCollection {
  name: string;
  /** opencollection.yml content. */
  root: Record<string, unknown>;
  items: ImportedItem[];
  /** environments/<name>.yml content. Secret variables appear as `{ secret: true, name }` only. */
  environments: { name: string; json: Record<string, unknown> }[];
  /** Values of secret variables, never written into the files; the app keeps them locally. */
  secrets: ImportedSecret[];
  /** Global variables (e.g. Postman globals), app-wide data rather than a collection file. */
  globals?: ImportedGlobal[];
  /** Things that could not be converted, as short Chinese sentences. */
  warnings: string[];
  /** Only environments (a Postman environment file): imported into a collection, no folder is made. */
  environmentsOnly?: boolean;
  /** Other files written into the collection (`.proto` files), paths relative to its root. */
  files?: ImportFile[];
}

export type ImportedItem =
  | { kind: "folder"; name: string; folder?: Record<string, unknown>; items: ImportedItem[] }
  | { kind: "request"; name: string; json: Record<string, unknown> };

export type ImportedRequest = Extract<ImportedItem, { kind: "request" }>;
export type ImportedFolder = Extract<ImportedItem, { kind: "folder" }>;

export interface ImportedSecret {
  environment: string;
  name: string;
  value: string;
}

export interface ImportedGlobal {
  name: string;
  value: string;
  secret?: boolean;
  disabled?: boolean;
}

/** A file handed to a multi-file importer (a collection directory, or several dropped files). */
export interface ImportFile {
  /** Path relative to the imported directory, `/` separated (a bare file name is fine). */
  path: string;
  text: string;
}
