import { existsSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { openStore } from "../store.js";
import { type LegacyRecord, scanLegacy } from "./legacy.js";

interface Options {
  source: string;
  database: string;
  guild: string;
  apply: boolean;
  skipIssues: boolean;
}

type Insert = readonly [statement: string, values: (string | number | null)[]];
type Read = readonly [
  statement: string,
  keys: (string | number)[],
  values: Record<string, string | number | null>,
];
type Summary = Record<LegacyRecord["kind"], { found: number; insert: number; identical: number }>;

function contract(row: LegacyRecord, guild: string): [read: Read, insert: Insert] {
  switch (row.kind) {
    case "keyword": {
      const { userId, keyword } = row.data;
      return [
        [
          "SELECT word FROM keyword WHERE guild=? AND user=? AND word=?",
          [guild, userId, keyword],
          { word: keyword },
        ],
        ["INSERT INTO keyword(guild,user,word) VALUES(?,?,?)", [guild, userId, keyword]],
      ];
    }
    case "profile": {
      const { userId, description, level, xp } = row.data;
      return [
        [
          "SELECT description,level,xp FROM profile WHERE guild=? AND user=?",
          [guild, userId],
          { description, level, xp },
        ],
        [
          "INSERT INTO profile(guild,user,description,level,xp) VALUES(?,?,?,?,?)",
          [guild, userId, description, level, xp],
        ],
      ];
    }
    case "status": {
      const { text } = row.data;
      return [
        ["SELECT text FROM presence WHERE guild=? AND text=?", [guild, text], { text }],
        ["INSERT INTO presence(guild,text) VALUES(?,?)", [guild, text]],
      ];
    }
    case "punishment": {
      const { userId, originalExpiry, count } = row.data;
      return [
        [
          "SELECT state,legacy_raw,count FROM punishment WHERE guild=? AND user=?",
          [guild, userId],
          { state: "pending_review", legacy_raw: originalExpiry, count },
        ],
        [
          "INSERT INTO punishment(guild,user,until,state,legacy_raw,count) VALUES(?,?,?,?,?,?)",
          [guild, userId, null, "pending_review", originalExpiry, count],
        ],
      ];
    }
    case "memo": {
      const { title, revision, body, modifiedAt } = row.data;
      return [
        [
          "SELECT body,deleted FROM memo_revision WHERE guild=? AND title=? AND revision=?",
          [guild, title, revision],
          { body, deleted: 0 },
        ],
        [
          "INSERT INTO memo_revision(guild,title,revision,deleted,body,updated_at) VALUES(?,?,?,?,?,?)",
          [guild, title, revision, 0, body, modifiedAt],
        ],
      ];
    }
  }
}

function readExisting(db: DatabaseSync | undefined, [sql, keys]: Read) {
  if (!db) return undefined;
  try {
    return db.prepare(sql).get(...keys);
  } catch (error) {
    if (error instanceof Error && /^no such table:/.test(error.message)) return undefined;
    throw error;
  }
}

function compare(db: DatabaseSync | undefined, read: Read): "insert" | "identical" | "conflict" {
  const existing = readExisting(db, read);
  if (!existing) return "insert";
  return Object.entries(read[2]).every(([key, value]) => existing[key] === value)
    ? "identical"
    : "conflict";
}

export async function runMigration(options: Options) {
  if (!/^\d+$/.test(options.guild)) throw new Error("대상 Discord 길드 ID가 필요합니다.");
  const source = realpathSync(options.source);
  const destination = resolve(options.database);
  let existingParent = dirname(destination);
  while (!existsSync(existingParent)) existingParent = dirname(existingParent);
  const destinationParent = resolve(
    realpathSync(existingParent),
    relative(existingParent, dirname(destination)),
  );
  for (const target of [
    destinationParent,
    ...(existsSync(destination) ? [realpathSync(destination)] : []),
  ]) {
    const pathFromSource = relative(source, target);
    if (
      pathFromSource === "" ||
      (pathFromSource !== ".." &&
        !pathFromSource.startsWith("../") &&
        !pathFromSource.startsWith("..\\") &&
        !isAbsolute(pathFromSource))
    ) {
      throw new Error("대상 DB를 기존 봇 폴더 밖에 지정하세요.");
    }
  }
  const scan = scanLegacy(source);
  if (!scan.files)
    throw new Error("인식할 파일이 없습니다. 기존 실행 폴더(Memo, User, Keyword 등)를 지정하세요.");
  const summary: Summary = {
    memo: { found: 0, insert: 0, identical: 0 },
    keyword: { found: 0, insert: 0, identical: 0 },
    profile: { found: 0, insert: 0, identical: 0 },
    punishment: { found: 0, insert: 0, identical: 0 },
    status: { found: 0, insert: 0, identical: 0 },
  };
  const existingDatabase = existsSync(options.database);
  const target = existingDatabase
    ? new DatabaseSync(options.database, { readOnly: true })
    : undefined;
  const groups = new Map<string, LegacyRecord[]>();
  const issues = [...scan.issues];
  const insertions: Insert[] = [];
  let backupPath: string | undefined;
  try {
    for (const row of scan.records) {
      const key =
        row.kind === "memo"
          ? JSON.stringify(["memo", row.data.title])
          : JSON.stringify([row.kind, row.key]);
      const rows = groups.get(key);
      if (rows) rows.push(row);
      else groups.set(key, [row]);
    }
    for (const group of groups.values()) {
      const first = group[0];
      if (!first) continue;
      const unique = new Map<string, LegacyRecord>();
      let conflict = false;
      for (const row of group) {
        const prev = unique.get(row.key);
        if (!prev) unique.set(row.key, row);
        else if (prev.kind === "memo" && row.kind === "memo") {
          if (prev.data.body !== row.data.body) conflict = true;
          if (
            (row.data.current && !prev.data.current) ||
            (row.data.current === prev.data.current && row.data.modifiedAt < prev.data.modifiedAt)
          )
            unique.set(row.key, row);
        } else if (JSON.stringify(prev.data) !== JSON.stringify(row.data)) conflict = true;
      }
      const counters = summary[first.kind];
      counters.found += unique.size;
      const planned: Insert[] = [];
      let identical = 0;
      let inserts = 0;
      for (const row of unique.values()) {
        const [read, insert] = contract(row, options.guild);
        const result = compare(target, read);
        if (result === "conflict") conflict = true;
        else if (result === "identical") identical++;
        else {
          inserts++;
          planned.push(insert);
        }
      }
      if (first.kind === "memo") {
        const revisions = [...unique.values()].filter(
          (x): x is Extract<LegacyRecord, { kind: "memo" }> => x.kind === "memo",
        );
        const currents = revisions.filter(({ data }) => data.current);
        const latest = revisions.reduce((a, c) => (c.data.revision > a.data.revision ? c : a));
        if (currents.length > 1 || (currents.length === 1 && !latest.data.current)) conflict = true;
        const { title, revision, body, modifiedAt, current } = latest.data;
        const deleted = current ? 0 : 1;
        const savedBody = current ? body : "";
        const result = compare(target, [
          "SELECT revision,deleted,body FROM memo WHERE guild=? AND title=?",
          [options.guild, title],
          { revision, deleted, body: savedBody },
        ]);
        if (result === "conflict") conflict = true;
        else if (result === "insert")
          planned.push([
            "INSERT INTO memo(guild,title,revision,deleted,body,updated_at) VALUES(?,?,?,?,?,?)",
            [options.guild, title, revision, deleted, savedBody, modifiedAt],
          ]);
      }
      if (conflict)
        issues.push({ file: first.file, reason: "원본 내부 또는 대상과 충돌해 이 항목을 건너뜀" });
      else {
        counters.identical += identical;
        counters.insert += inserts;
        insertions.push(...planned);
      }
    }
    const blocked = issues.length > 0 && !options.skipIssues;
    if (options.apply && !blocked && target && insertions.length) {
      backupPath = `${options.database}.before-legacy-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`;
      await backup(target, backupPath);
    }
    if (!options.apply || blocked || !insertions.length)
      return {
        summary,
        issues,
        missing: scan.missing,
        applied: false,
        blocked,
        backupPath,
        newDatabase: !existingDatabase,
      };
  } finally {
    target?.close();
  }
  const db = openStore(options.database);
  let committed = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    for (const [statement, values] of insertions) db.prepare(statement).run(...values);
    db.exec("COMMIT");
    committed = true;
  } finally {
    if (!committed && db.isTransaction) db.exec("ROLLBACK");
    db.close();
    if (!committed && !existingDatabase) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(options.database + suffix, { force: true });
    }
  }
  return {
    summary,
    issues,
    missing: scan.missing,
    applied: true,
    blocked: false,
    backupPath,
    newDatabase: !existingDatabase,
  };
}
