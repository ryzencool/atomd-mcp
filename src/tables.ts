// The Durable Object's database.

const TABLES = `
  -- What the program itself knows: when the last message was sent, the sealed
  -- connection, how far reading is. JSON.
  CREATE TABLE IF NOT EXISTS facts(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
  -- The files. A file's content stays sealed with the vault's key: here, or in
  -- parts when it is large.
  CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, dir TEXT, name TEXT, oid BLOB, size INT, mtime INT, sealed BLOB, UNIQUE(dir, name));
  CREATE TABLE IF NOT EXISTS parts(file INT, n INT, oid BLOB, sealed BLOB, PRIMARY KEY(file, n)) WITHOUT ROWID;
  CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, body, tails, content='', contentless_delete=1, tokenize='ascii');
  -- The folders. oid is there once all below it is read: the same one again
  -- needs no look inside.
  CREATE TABLE IF NOT EXISTS dirs(parent TEXT, name TEXT, oid BLOB, PRIMARY KEY(parent, name)) WITHOUT ROWID;
  -- The packs' sealed indexes, which never change.
  CREATE TABLE IF NOT EXISTS packs(pack TEXT PRIMARY KEY, idx BLOB) WITHOUT ROWID;
  -- What the sign-in of Claude's and ChatGPT's websites keeps (./oauth.ts).
  CREATE TABLE IF NOT EXISTS oauth(k TEXT PRIMARY KEY, v TEXT, until INT) WITHOUT ROWID;
  -- Wrong tokens, by where they came from.
  CREATE TABLE IF NOT EXISTS tries(ip TEXT PRIMARY KEY, since INT, n INT) WITHOUT ROWID;`;

type Row = Record<string, any>;

export class Tables {
  constructor(readonly storage: DurableObjectStorage) {
    this.make();
  }
  private make() {
    this.storage.sql.exec(TABLES);
  }
  all(query: string, ...args: unknown[]): Row[] {
    return this.storage.sql.exec(query, ...(args as SqlStorageValue[])).toArray();
  }
  one(query: string, ...args: unknown[]): Row | undefined {
    return this.all(query, ...args)[0];
  }
  tx<T>(f: () => T): T {
    return this.storage.transactionSync(f);
  }
  get<T>(k: string): T | undefined {
    const row = this.one("SELECT v FROM facts WHERE k=?", k);
    return row && JSON.parse(row.v);
  }
  put(k: string, v: unknown) {
    if (v === undefined || v === null) this.all("DELETE FROM facts WHERE k=?", k);
    else this.all("INSERT OR REPLACE INTO facts VALUES (?,?)", k, JSON.stringify(v));
  }
  /** Nothing is left: the whole database goes, and the alarm. */
  async wipe(then: () => void) {
    // Together with what follows it, as nothing is awaited in between.
    const gone = this.storage.deleteAll();
    this.make();
    then();
    await gone;
  }
  /** The vault's content goes, to be read anew; the connection stays. */
  empty() {
    this.tx(() => {
      for (const t of ["files", "parts", "dirs", "packs"]) this.all(`DELETE FROM ${t}`);
      this.all("INSERT INTO words(words) VALUES ('delete-all')");
      this.all("DELETE FROM facts WHERE k IN ('read', 'total')");
    });
  }
}
